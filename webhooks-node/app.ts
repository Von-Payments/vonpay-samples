/**
 * The webhook receiver: the Express app and its handlers. `server.ts` reads
 * the settings and starts it; tests can start it with their own `fulfilOrder`.
 */
import express, { type Express, type Request, type Response } from "express";
import type { ChargeSucceededEvent, SubscriptionEventData, VonPayCheckout, WebhookEvent } from "@vonpay/checkout-node";

// ─── Event-id claims (the idempotency guard) ────────────────────────────
// Production deployments MUST replace this with a durable store (Redis, or a
// Postgres table with a UNIQUE index on the event id). An in-memory Map
// evaporates on process restart and does not deduplicate across instances
// behind a load balancer, both exactly the conditions a retry storm exploits.
// See "Going to production" in the README.
//
// Each event id is "processing" while one delivery handles it, and "done" once
// the handler succeeded.
const handledKeys = new Map<string, "processing" | "done">();
const HANDLED_KEY_CAP = 10_000;

/**
 * Claim an event BEFORE handling it. Returns "claimed" when this delivery now
 * owns the event, or the state another delivery left: "processing" (a delivery
 * is handling it right now) or "done" (handled already).
 *
 * ⛔ CLAIM FIRST, AND RECORD "done" ONLY ON SUCCESS. Two shapes are wrong:
 * - Check, handle, then mark: a retry that arrives while a slow handler is
 *   still running sees "not handled" and runs the handler a second time.
 * - Mark "done" on arrival: if the handler then throws, every later delivery
 *   (including a manual resend) is dropped as a duplicate. The buyer has paid
 *   and the order never ships, while the endpoint answers 200.
 * So the claim is "processing", `finishEvent` records "done" after the handler
 * succeeded, and `releaseEvent` removes the claim when it failed, so the retry
 * can claim it again.
 *
 * In a database: `INSERT INTO processed_events (event_id, status) VALUES ($1,
 * 'processing') ON CONFLICT DO NOTHING`. One row inserted = claimed; zero = read
 * the row's status.
 */
function claimEvent(key: string): "claimed" | "processing" | "done" {
  const state = handledKeys.get(key);
  if (state !== undefined) return state;
  if (handledKeys.size >= HANDLED_KEY_CAP) {
    // Forget the oldest finished id (a Map iterates in insertion order).
    // ⚠️ A forgotten id reads as new again if it is ever redelivered: one more
    // reason the durable store is not optional in production.
    for (const [old, s] of handledKeys) {
      if (s === "done") {
        handledKeys.delete(old);
        break;
      }
    }
  }
  handledKeys.set(key, "processing");
  return "claimed";
}

/** The handler succeeded: record the event as done (newest last, for the cap). */
function finishEvent(key: string): void {
  handledKeys.delete(key);
  handledKeys.set(key, "done");
}

/** The handler failed: remove the claim, so the retry runs the handler again. */
function releaseEvent(key: string): void {
  if (handledKeys.get(key) === "processing") handledKeys.delete(key);
}

// ─── Orders: paid at most once ──────────────────────────────────────────
// The event-id claim stops a REDELIVERY of one event. It does not stop two
// DIFFERENT events for the same order: a second payment on the same checkout,
// for example. So fulfilment is also keyed to the ORDER. A stand-in for your
// orders table: "fulfilling" while fulfilment runs, "paid" once it succeeded.
const paidOrders = new Map<string, "fulfilling" | "paid">();
const PAID_ORDER_CAP = 10_000;

/**
 * Mark the order paid, once. Returns "claimed" when this event now owns the
 * order's fulfilment; "already_paid" or "fulfilling" when another event got
 * there first, and then it is a no-op.
 *
 * In a database this is one conditional write, `UPDATE orders SET status =
 * 'paid' WHERE id = $1 AND status <> 'paid' RETURNING id` (one row = claimed),
 * in the same transaction as the fulfilment job it queues.
 */
function claimPaid(orderKey: string): "claimed" | "already_paid" | "fulfilling" {
  const state = paidOrders.get(orderKey);
  if (state === "paid") return "already_paid";
  if (state === "fulfilling") return "fulfilling";
  if (paidOrders.size >= PAID_ORDER_CAP) {
    // ⚠️ In memory only: a forgotten order could be fulfilled again. Your
    // orders table keeps every order.
    for (const [old, s] of paidOrders) {
      if (s === "paid") {
        paidOrders.delete(old);
        break;
      }
    }
  }
  paidOrders.set(orderKey, "fulfilling");
  return "claimed";
}

/**
 * The order a payment is for. A hosted checkout or a card form: the session
 * you created for the order. A direct charge with no session: its payment.
 */
const orderKeyOf = (data: { session_id: string | null; payment_intent_id: string | null }): string | null =>
  data.session_id ?? data.payment_intent_id;

/**
 * Your fulfilment: mark the order row paid, ship, send the receipt. It runs at
 * most once per order. This stand-in only logs. Session and transaction ids
 * are sensitive deep-link tokens: pass them to your fulfilment system, but keep
 * them out of log lines.
 */
async function logFulfilment(_orderKey: string, event: ChargeSucceededEvent): Promise<void> {
  console.log({
    level: "info",
    route: "/webhooks/vonpay",
    event: event.type,
    msg: "order_fulfilled",
    merchantId: event.merchant_id,
    amount: event.data.amount,
    currency: event.data.currency,
  });
}

// ─── Subscriptions: what your system keeps ──────────────────────────────
// A stand-in for your own database (orders, memberships). Replace both maps
// with real tables; the handlers below show WHAT to store and WHEN.
//
// Subscription events are opt-in: an endpoint receives them only when it lists
// each one by name (`"*"` does not include them). Select all five:
// subscription.created, .renewed, .payment_failed, .cancelled, .updated.
interface Membership {
  subscriptionId: string; // vsub_live_… / vsub_test_…
  status: string; // an open list: store unknown values as sent
  renewalAmount: number | null; // minor units
  currency: string | null;
  nextBillAt: number | null; // Unix seconds; null while paused, held or ended
  cancelReason: string | null;
  lastDeclineCode: string | null;
  metadata: Record<string, unknown>; // your sign-up metadata, as you sent it
  lastEventAt: number; // the envelope `created` of the newest event applied
}
const memberships = new Map<string, Membership>(); // key: subscription_id
// One renewal order per subscription and cycle. Keyed by the BUSINESS pair,
// not only the event id: it is the line that must never be crossed twice.
const renewalOrders = new Map<string, { paymentIntentId: string | null; amount: number | null }>();

/**
 * Apply the state an event carries. Every subscription event carries the whole
 * current state, so applying the newest one is enough.
 *
 * ⚠️ Events arrive in NO guaranteed order. An older event that arrives late (a
 * redelivered `renewed` after the `cancelled`) must not bring an ended
 * membership back, so state from an event older than the newest one applied is
 * skipped. Same-second events still apply. Where order matters to you, re-read
 * the subscription with `subscriptions.retrieve(id)` instead.
 */
function applyState(data: SubscriptionEventData, created: number): Membership {
  const m: Membership = memberships.get(data.subscription_id) ?? {
    subscriptionId: data.subscription_id,
    status: data.status,
    renewalAmount: null,
    currency: null,
    nextBillAt: null,
    cancelReason: null,
    lastDeclineCode: null,
    metadata: {},
    lastEventAt: 0,
  };
  if (created >= m.lastEventAt) {
    m.status = data.status;
    m.renewalAmount = data.renewal_amount;
    m.currency = data.currency;
    m.nextBillAt = data.next_bill_at;
    m.cancelReason = data.cancel_reason; // null unless the membership has ended
    // `{}` when you sent none (or more than about 7 KB): applied as sent.
    m.metadata = data.metadata ?? m.metadata;
    m.lastEventAt = created;
  } else {
    console.log({ level: "info", route: "/webhooks/vonpay", msg: "older_event_state_skipped", subscriptionId: m.subscriptionId });
  }
  memberships.set(m.subscriptionId, m);
  return m;
}

/**
 * One handler per subscription event. Each one is safe to run twice: the event
 * id guard in the route stops a redelivery, and each write below is keyed so a
 * repeat changes nothing (for example a second `subscription.renewed` for the
 * same cycle creates no second order).
 */
function handleSubscriptionEvent(type: string, d: SubscriptionEventData, created: number): void {
  switch (type) {
    case "subscription.created":
      // Link the Von Payments subscription to YOUR record: by the sign-up
      // payment (`payment_intent_id`) or by the ids you put in `metadata`.
      // The sign-up's 201 answer may already have given you `subscription.id`;
      // if it was null there, this event is where you learn it.
      applyState(d, created);
      break;
    case "subscription.renewed": {
      // A renewal charge succeeded: build the renewal order HERE (not from
      // charge.succeeded). Same item, cycle `billing_cycle`, amount `amount`,
      // payment `payment_intent_id`. The order is created even when the event
      // arrives late: it is keyed by the cycle, not by arrival order.
      if (d.billing_cycle === null) {
        // Never expected on a renewal. Throwing leaves the event unrecorded, so
        // a resend can retry it, instead of filing every such renewal under one key.
        throw new Error("subscription.renewed without billing_cycle");
      }
      const m = applyState(d, created);
      if (m.lastEventAt === created) m.lastDeclineCode = null; // the renewal paid
      const orderKey = `${d.subscription_id}:${d.billing_cycle}`;
      if (renewalOrders.has(orderKey)) {
        console.log({ level: "info", route: "/webhooks/vonpay", msg: "renewal_order_exists", orderKey });
      } else {
        renewalOrders.set(orderKey, { paymentIntentId: d.payment_intent_id, amount: d.amount });
        console.log({ level: "info", route: "/webhooks/vonpay", msg: "renewal_order_created", orderKey, amount: d.amount });
      }
      break;
    }
    case "subscription.payment_failed": {
      // One event per declined attempt; the membership is past due and retries
      // follow. `status: "failed"` means it was the final try and the
      // membership has ended: no subscription.cancelled follows, so this is
      // where you end it (`cancel_reason` says why).
      const m = applyState(d, created);
      if (m.lastEventAt === created) m.lastDeclineCode = d.decline_code;
      break;
    }
    case "subscription.cancelled":
      // Any cancel: your API call, your staff, the customer, a chargeback, or a
      // revoked card permission. No refund is implied.
      applyState(d, created);
      break;
    case "subscription.updated":
      // Paused, resumed, held, released, price / discount / date / interval
      // changed, card updated, a cancel scheduled or withdrawn, or restarted (a
      // restart is an update, never a second `created`). The event carries the
      // new state, so applying it is enough; `changed_fields` says what moved
      // and `actor` says who moved it (show it in your support view).
      applyState(d, created);
      console.log({
        level: "info",
        route: "/webhooks/vonpay",
        event: type,
        changedFields: d.changed_fields,
        actor: d.actor?.type ?? null,
      });
      break;
  }
}

/** `subscription_id` on a payment event: set when Von Payments charged it for a subscription. */
const subscriptionIdOf = (data: object): string | null =>
  (data as { subscription_id?: string | null }).subscription_id ?? null;


export interface AppDeps {
  /** The SDK client: only `webhooks.constructEvent` is used. */
  vonpay: Pick<VonPayCheckout, "webhooks">;
  /** The per-endpoint `whsec_*` signing secret (NOT your API key). */
  webhookSecret: string;
  /** Your fulfilment for a paid order. Runs at most once per order. */
  fulfilOrder?: (orderKey: string, event: ChargeSucceededEvent) => Promise<void>;
}

export function createApp({ vonpay, webhookSecret, fulfilOrder = logFulfilment }: AppDeps): Express {
  const app = express();

  // IMPORTANT: webhook signature verification is byte-for-byte over the RAW
  // request body. If `express.json()` (or any other body parser) runs first it
  // parses the buffer into an object and the original bytes are lost — the HMAC
  // will not match.
  //
  // The fix is to mount `express.raw()` ON THE WEBHOOK ROUTE ONLY, ABOVE the
  // generic JSON parser. The route receives `req.body` as a Buffer, untouched.
  // Any other route (health, etc.) still gets parsed JSON.
  app.use("/webhooks/vonpay", express.raw({ type: "application/json", limit: "1mb" }));
  app.use(express.json());

  /**
   * charge.succeeded: fulfil the order, at most once. Throws when fulfilment
   * fails, so the route answers 500 and the delivery is retried.
   */
  async function onChargeSucceeded(event: ChargeSucceededEvent): Promise<void> {
    // ⛔ A LATE payment that Von Payments already refunded in full: it arrived
    // after its checkout was closed as not paid, and the buyer got the money
    // back. Do NOT fulfil on it, and do not change the order: a payment the
    // buyer made another way is a different event.
    if (event.data.late_payment_auto_refunded === true) {
      console.log({
        level: "warn",
        route: "/webhooks/vonpay",
        event: event.type,
        msg: "late_payment_auto_refunded_not_fulfilled",
        merchantId: event.merchant_id,
      });
      return;
    }
    const orderKey = orderKeyOf(event.data);
    if (orderKey === null) {
      // No session and no payment id: nothing to tie it to. A person checks it.
      console.warn({ level: "warn", route: "/webhooks/vonpay", event: event.type, msg: "payment_without_order_key" });
      return;
    }
    // ⛔ This sample keeps no order table, so it cannot compare what was paid
    // with what was ordered. Your app must: before fulfilling, check that
    // `event.data.amount` and `event.data.currency` are your order's, and hold
    // any other payment for a person (see the checkout-express sample).
    //
    // ⛔ Claim the ORDER before fulfilling. A second event for an order that is
    // already paid (or being fulfilled) fulfils nothing. Two payments on one
    // order means the buyer may have paid twice: a person checks it and refunds one.
    const paid = claimPaid(orderKey);
    if (paid !== "claimed") {
      console.warn({ level: "warn", route: "/webhooks/vonpay", event: event.type, msg: "order_already_paid", state: paid });
      return;
    }
    try {
      await fulfilOrder(orderKey, event);
    } catch (err) {
      // Not fulfilled: free the order, so the retry can fulfil it.
      paidOrders.delete(orderKey);
      throw err;
    }
    paidOrders.set(orderKey, "paid");
  }

  /** Act on one verified event. Throws when OUR handling failed. */
  async function handleEvent(event: WebhookEvent): Promise<void> {
    // A payment Von Payments made for a subscription (a renewal, a "bill now",
    // or the overdue charge on a card update) carries `subscription_id` and
    // `billing_cycle` on charge.* and payment_intent.*; a sign-up and every
    // other payment carry null. Do NOT fulfil it, or fail an order, as a new
    // purchase: the order comes from subscription.renewed and a failed renewal
    // from subscription.payment_failed. A REFUND of a renewal charge is still a
    // refund: charge.refunded is not skipped.
    const isPaymentEvent = event.type.startsWith("charge.") || event.type.startsWith("payment_intent.");
    const subscriptionId = isPaymentEvent && event.type !== "charge.refunded" ? subscriptionIdOf(event.data) : null;
    if (subscriptionId !== null) {
      console.log({ level: "info", route: "/webhooks/vonpay", event: event.type, msg: "renewal_payment", subscriptionId });
      return;
    }
    switch (event.type) {
      case "subscription.created":
      case "subscription.renewed":
      case "subscription.payment_failed":
      case "subscription.cancelled":
      case "subscription.updated":
        handleSubscriptionEvent(event.type, event.data, event.created);
        break;
      case "charge.succeeded":
        // This is the fulfilment event.
        await onChargeSucceeded(event);
        break;
      case "charge.failed":
        // → mark the order failed; surface the failure reason in the buyer UI.
        // Do NOT fulfill on a failed charge, and never undo a paid order on
        // one: events arrive out of order.
        console.log({
          level: "info",
          route: "/webhooks/vonpay",
          event: event.type,
          merchantId: event.merchant_id,
          error: event.data.failure_reason,
          failureCode: event.data.failure_code,
        });
        break;
      case "charge.refunded":
        // → reverse fulfillment, post a credit memo, notify the buyer.
        //
        // ⛔ Not when `reason` is `abandoned_payment_reversed` (or the event
        // carries `late_payment_auto_refunded: true`): Von Payments gave back
        // a LATE payment by itself and no sale was refunded. Do not cancel or
        // refund the order on it, and do not refund it again. Such an event
        // can arrive with no charge.succeeded before it: key it by
        // `payment_intent_id`.
        //
        // ⚠️ Read `refund_amount` (what THIS event moved) and
        // `amount_refunded_total` (running total against the charge), NOT
        // `amount` or `is_partial` (deprecated). Those two are ambiguous across
        // payment connectors on a SECOND partial refund — some report this
        // refund's delta and some the cumulative total, and nothing on the wire
        // tells you which. Decide "is this charge now fully refunded?" by
        // comparing `amount_refunded_total` against `original_charge_amount`.
        console.log({
          level: "info",
          route: "/webhooks/vonpay",
          event: event.type,
          merchantId: event.merchant_id,
          refundId: event.data.refund_id,
          refundAmount: event.data.refund_amount,
          refundedTotal: event.data.amount_refunded_total,
          originalChargeAmount: event.data.original_charge_amount,
          currency: event.data.currency,
        });
        break;
      case "refund.failed":
        // → a refund could NOT be completed. No money moved on this event:
        // `refund_amount` is the reversal that failed to go through. Put the
        // order back in a "refund owed" state and alert someone — nothing
        // retries this for you. `reason_code` is an OPEN set; branch with a
        // default. `refund_declined` (or `refund_before_settlement`): the
        // refund was refused. `refund_unresolved`: no provider response, so the
        // true state is unknown; do NOT assume the buyer was not paid.
        // ⛔ `late_payment_reverse_failed`: Von Payments could not give back a
        // LATE payment by itself, and its team finishes it. Do NOT refund it.
        // `retry_available` says whether a retry is permitted at all.
        console.log({
          level: "warn",
          route: "/webhooks/vonpay",
          event: event.type,
          merchantId: event.merchant_id,
          refundId: event.data.refund_id,
          refundAmount: event.data.refund_amount,
          reasonCode: event.data.reason_code,
          retryAvailable: event.data.retry_available,
        });
        break;
      case "charge.late_payment_kept":
        // Late money that you kept: its automatic give-back failed, and Von
        // Payments recorded your decision to keep it (it closes the
        // `refund.failed` named in `closes_event_id`). No money moved on this
        // event. Record it as kept against the payment (`payment_intent_id`),
        // for your books. This sample keeps no order table, so a person must
        // check it: find the order by `payment_intent_id`; one still unpaid
        // was paid after all, late, so they fulfil it. ⛔ Do NOT refund it, and
        // do not treat it as a new sale. If you did not mean to keep it,
        // contact Von Payments. A paid order stays paid.
        console.warn({
          level: "warn",
          route: "/webhooks/vonpay",
          event: event.type,
          msg: "late_payment_kept_check_by_hand",
          note: "A late payment for this order was kept. A person must check it: record it against the payment and fulfil the order. Do not refund it.",
          merchantId: event.merchant_id,
          paymentIntentId: event.data.payment_intent_id,
          amount: event.data.amount,
          currency: event.data.currency,
          reason: event.data.reason,
        });
        break;
      default:
        // Forward-compatible — unknown events are a no-op. The 200 below acks
        // the delivery; new event types may ship without an SDK bump, so never
        // 5xx an event you don't recognize (that just triggers redelivery).
        console.log({
          level: "info",
          route: "/webhooks/vonpay",
          msg: "unknown_event_ignored",
          event: event.type,
        });
    }
  }

  // ─── Webhook receiver ─────────────────────────────────────────────────
  // Header:  `x-vonpay-signature: t=<unix>,v1=<hex>` — the signed timestamp lives
  //          INSIDE the header (the `t=` part); there is no separate timestamp
  //          header.
  // Secret:  the per-endpoint `whsec_*` signing secret (NOT your API key).
  // Events:  charge.succeeded, charge.failed, charge.refunded, refund.failed,
  //          charge.late_payment_kept, and (opt-in, select each by name)
  //          subscription.created, .renewed, .payment_failed, .cancelled and
  //          .updated.
  //          ⚠️ NOT session.succeeded — it can be subscribed, but it is sent only
  //          for a payment on the checkout page Von Payments hosts, and
  //          charge.succeeded is sent for that payment too. Fulfil from one
  //          family only, and charge.* covers every payment path.
  //          (`refund.created` never existed at all.)
  //
  // `vonpay.webhooks.constructEvent` does the whole verify-and-parse step in one
  // call: it parses the header, recomputes HMAC-SHA256 over `${t}.${rawBody}`,
  // timing-safe-compares against each `v1=` entry (multiple entries appear during
  // a secret rotation window — it accepts on any match), enforces the replay
  // window (reject if `now - t > 5 min` or `t - now > 30 sec`), and returns a
  // typed WebhookEvent. It throws on any failure — there is no need to hand-roll
  // the HMAC.
  app.post("/webhooks/vonpay", async (req: Request, res: Response): Promise<void> => {
    const signature = req.headers["x-vonpay-signature"];
    if (typeof signature !== "string") {
      res.status(400).json({ error: "Missing x-vonpay-signature header" });
      return;
    }

    let event: WebhookEvent;
    try {
      event = vonpay.webhooks.constructEvent(
        req.body as Buffer, // raw body — express.raw made this a Buffer
        signature,
        webhookSecret, // per-endpoint whsec_* signing secret
      );
    } catch (err) {
      // 400 (not 200) on signature/replay-window failure. Returning 200 here
      // would tell the delivery engine the request was accepted and suppress the
      // legitimate retry. Log only err.message — passing the full error object to
      // a structured logger may serialize signature / HMAC bytes from its
      // diagnostic fields, which must never reach stdout.
      console.warn({
        level: "warn",
        route: "/webhooks/vonpay",
        msg: "signature_verification_failed",
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(400).json({ error: "Invalid signature" });
      return;
    }

    // A "Send test event" delivery is signed and can carry a real order's ids: acknowledge it and do nothing else.
    if (event.test_event === true) {
      res.status(200).json({ received: true });
      return;
    }

    // Idempotency guard: claim the event id BEFORE the handler runs. A
    // redelivery (after a transient 5xx, a manual resend, or during a secret
    // rotation) carries the same `event.id` (`vp_evt_*`), unique per outbound
    // event. Do NOT build a composite key from the payload: one money movement
    // can emit more than one event, so a payload-derived key can collapse two
    // distinct events into one and silently drop the second.
    const dedupeKey = event.id;
    const claim = claimEvent(dedupeKey);
    const isFirstDelivery = claim === "claimed";
    // ⛔ THIS EARLY RETURN IS THE GUARD: the handler below runs only for the
    // delivery that claimed the event.
    if (!isFirstDelivery) {
      if (claim === "done") {
        // Handled already. 200 (not 4xx) is deliberate: the delivery WAS
        // accepted, we have simply already acted on it. A non-2xx here would
        // make the sender retry the duplicate it just sent.
        console.log({ level: "info", route: "/webhooks/vonpay", msg: "duplicate_delivery_ignored", event: event.type, dedupeKey });
        res.status(200).json({ received: true, deduped: true });
      } else {
        // Another delivery of this event is being handled right now. Not 200:
        // if that one fails, this event must still be retried. 409 makes the
        // sender try again later, when the event is done (200) or free again.
        console.log({ level: "info", route: "/webhooks/vonpay", msg: "delivery_in_progress", event: event.type, dedupeKey });
        res.status(409).json({ error: "Event is being processed" });
      }
      return;
    }

    try {
      await handleEvent(event);
    } catch (handlerErr) {
      // The signature is verified, but WE failed to act on the event (a database
      // write, a fulfilment call). Free the claim and reply with a 500, so the
      // sender retries on its schedule and the retry runs the handler again: most
      // handler failures are transient, and a 200 here would drop a paid order
      // with nothing left to retry it. If the failure is a bug in this code, the
      // retries fail the same way and stop at the end of the schedule; alert on
      // the log line below (Sentry, Datadog) so on-call fixes it and resends the
      // event.
      releaseEvent(dedupeKey);
      console.error({
        level: "error",
        route: "/webhooks/vonpay",
        msg: "handler_failed_after_verification",
        dedupeKey,
        error: handlerErr instanceof Error ? handlerErr.message : String(handlerErr),
      });
      res.status(500).json({ error: "Handler failed" });
      return;
    }

    // ⛔ "done" is recorded only here, after the handler succeeded.
    finishEvent(dedupeKey);
    res.status(200).json({ received: true });
  });

  // ─── Health ───────────────────────────────────────────────────────────
  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/", (_req, res) => {
    res.type("text/plain").send(
      [
        "Von Payments — webhook receiver sample",
        "",
        "POST /webhooks/vonpay  — verifies x-vonpay-signature (t=,v1=) with your whsec_* secret",
        "GET  /health",
        "",
        "Register your public URL at app.vonpay.com/dashboard/developers/webhooks.",
      ].join("\n"),
    );
  });

  return app;
}
