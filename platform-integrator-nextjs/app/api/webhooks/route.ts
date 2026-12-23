import { NextRequest, NextResponse } from "next/server";
import { VonPayCheckout } from "@vonpay/checkout-node";
import {
  findTenantByVonPayMerchantId,
  getTenantCredentials,
  type Tenant,
} from "@/lib/tenants";
import { claimPaid, getOrderBySession, type OrderRecord } from "@/lib/orders";

/**
 * POST /api/webhooks — multi-tenant webhook receiver.
 *
 * The platform receives webhooks from Von Payments for ALL its tenants
 * at this single endpoint. Each event payload includes a `merchant_id`
 * field — the platform routes the event back to the right tenant by
 * looking up the merchant_id in its DB.
 *
 * Signature model: each webhook endpoint is signed with the per-endpoint
 * `whsec_*` secret minted when that endpoint is registered in the
 * dashboard — NOT your API key. Each of your tenants registers their own
 * webhook endpoint in their own dashboard, so each tenant has their own
 * `whsec_*`. The verifier therefore needs the right `whsec_*` for the
 * right event. The challenge: we need to know which tenant this event
 * belongs to *before* we can pick the right secret to verify with.
 *
 * Solution:
 *   1. Parse the body as JSON without verifying (read-only)
 *   2. Extract merchant_id from the parsed payload
 *   3. Look up the tenant + their `whsec_*` endpoint secret
 *   4. Verify the signature using that `whsec_*` against the RAW body
 *   5. If valid: process the event. If invalid: 400.
 *
 * The body parse in step 1 is a read; we don't act on the data until
 * step 4 confirms it's authentic. This is safe because parsing JSON
 * doesn't have side effects, and the body is capped at 1 MB before it is
 * read (MAX_WEBHOOK_BYTES), so an unsigned request cannot make this route
 * buffer or parse more than that. A per-tenant URL
 * (`/api/webhooks/<tenant>`) avoids the unverified parse altogether.
 *
 * The signed timestamp lives INSIDE the `x-vonpay-signature` header
 * (`t=<unix>,v1=<hex>`) — there is no separate timestamp header, and
 * `constructEvent` takes 3 args: (rawBody, signatureHeader, secret).
 */

// Idempotency: in-memory claims for this process. Replace with a database
// table in production — webhook deliveries can hit multiple instances and you
// must dedupe across them.
//
// The key is the TENANT plus the event `id` (`vp_evt_*`) — see the handler
// below for why the tenant is part of it.
const eventKeys = new Map<string, { state: "handling" | "handled"; at: number }>();
const SEEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h
// And at most this many keys, so a flood of signed deliveries inside the 24 h
// cannot grow the map without limit.
const SEEN_KEY_CAP = 10_000;

/**
 * Claim an event BEFORE acting on it.
 * - "claimed": this delivery now holds the event. Handle it, then call
 *   `finishEvent`, or `releaseEvent` if the handler fails.
 * - "handling": another delivery of the same event is being handled now.
 * - "handled": the event was handled already.
 *
 * ⛔ CLAIM FIRST. "Check, act, then record" lets a slow handler and a
 * redelivery (sent because the first answer was slow) both pass the check and
 * both act: the order is fulfilled twice.
 *
 * ⛔ And a claim is not a record of success. If the handler throws, the claim
 * is given back (`releaseEvent`), so the redelivery genuinely retries. Marking
 * an event done on arrival drops every later delivery, including a manual
 * resend, after a first attempt that failed: the buyer has paid and the
 * platform never updates its model.
 *
 * In a database the claim is one insert into a table with a UNIQUE index on
 * (tenant, event id), as `handling`, updated to `handled` when done and
 * deleted when the handler fails. That also survives the restart this Map
 * does not.
 */
function claimEvent(eventKey: string): "claimed" | "handling" | "handled" {
  const now = Date.now();
  // Sweep stale entries cheap (every call — the map is small).
  for (const [k, entry] of eventKeys) {
    if (now - entry.at > SEEN_TTL_MS) eventKeys.delete(k);
  }
  const entry = eventKeys.get(eventKey);
  if (entry !== undefined) return entry.state;
  if (eventKeys.size >= SEEN_KEY_CAP) {
    // Forget the oldest key (a Map iterates in insertion order). ⚠️ A forgotten
    // key reads as new again if it is ever redelivered: one more reason for
    // the durable table described above.
    const oldest = eventKeys.keys().next().value;
    if (oldest !== undefined) eventKeys.delete(oldest);
  }
  eventKeys.set(eventKey, { state: "handling", at: now });
  return "claimed";
}

/** Record a claimed event as handled. Call only AFTER processing has succeeded. */
function finishEvent(eventKey: string): void {
  const entry = eventKeys.get(eventKey);
  if (entry !== undefined) entry.state = "handled";
  else eventKeys.set(eventKey, { state: "handled", at: Date.now() });
}

/** Give back the claim of an event whose handler failed, so its redelivery runs the handler again. */
function releaseEvent(eventKey: string): void {
  if (eventKeys.get(eventKey)?.state === "handling") eventKeys.delete(eventKey);
}

/**
 * The order a payment event is about, ONLY if it belongs to `tenantId`.
 *
 * ⛔ A valid signature proves which TENANT sent the event, not which order it
 * may touch. Each tenant registers its own endpoint and can read its own
 * `whsec_*`, so a tenant (or anyone who obtains one tenant's secret) can sign
 * an event that names ANOTHER tenant's session id. Session ids are not
 * secret: they travel in checkout and return URLs. Without this check, that
 * event would mark another tenant's order paid. The confirm page applies the
 * same rule: it refuses an order whose `tenantId` is not this tenant's.
 */
function orderOfTenant(tenantId: string, sessionId: string | null | undefined): OrderRecord | undefined {
  if (!sessionId) return undefined;
  const order = getOrderBySession(sessionId);
  return order && order.tenantId === tenantId ? order : undefined;
}

// A real delivery is a few kilobytes. Refuse anything larger BEFORE reading it.
const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** The request body as text, or null when it is larger than MAX_WEBHOOK_BYTES. */
async function readCappedBody(req: NextRequest): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_WEBHOOK_BYTES) return null;
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_WEBHOOK_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(req: NextRequest) {
  // Read raw body — required for HMAC verification. Capture this BEFORE
  // JSON parsing; re-serialized JSON will not match the signature.
  const rawBody = await readCappedBody(req);
  if (rawBody === null) {
    return NextResponse.json({ error: "body_too_large" }, { status: 413 });
  }
  const signature = req.headers.get("x-vonpay-signature") ?? "";

  // Step 1+2: peek at the payload to find merchant_id. We're NOT
  // trusting the data yet — just routing. Read only the envelope's own
  // `merchant_id`, the field the verified event is checked against below.
  let peekedMerchantId: string;
  try {
    const peek = JSON.parse(rawBody);
    peekedMerchantId = typeof peek?.merchant_id === "string" ? peek.merchant_id : "";
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!peekedMerchantId) {
    return NextResponse.json({ error: "missing_merchant_id" }, { status: 400 });
  }

  // Step 3: route to the tenant.
  const tenant = findTenantByVonPayMerchantId(peekedMerchantId);
  if (!tenant) {
    // Unknown merchant — possibly a misconfigured webhook URL or a
    // merchant we offboarded. Log + 200 (so Von Payments doesn't keep
    // retrying forever) but don't process. `peekedMerchantId` comes from the
    // UNVERIFIED body — sanitize before logging so a crafted payload can't
    // inject newlines/escape sequences into the log stream.
    const safeMerchantId = peekedMerchantId.replace(/[^\w-]/g, "?").slice(0, 64);
    console.warn(`Webhook for unknown merchant '${safeMerchantId}' — ignoring`);
    return NextResponse.json({ received: true, routed: false });
  }
  let credentials;
  try {
    credentials = getTenantCredentials(tenant.id);
  } catch (err) {
    // This tenant's secret is missing or still the .env.example value. 500,
    // not 4xx: the delivery is fine; this server is not configured yet, and
    // the retry succeeds once it is.
    console.error(
      `Webhook for tenant ${tenant.id} refused:`,
      err instanceof Error ? err.message : String(err),
    );
    return NextResponse.json({ error: "webhook_secret_not_configured" }, { status: 500 });
  }
  const { vpSk, webhookSecret } = credentials;

  // Step 4: verify against the tenant's endpoint secret (whsec_*), using
  // the SDK's constructEvent which throws on signature mismatch, stale
  // timestamp, or malformed header. The SDK client is instantiated with
  // the tenant's API key so its error reporter is tenant-scoped; the
  // signature itself is checked against the whsec_* endpoint secret.
  // Shorter than the SDK's defaults (30 s a try, 2 retries): besides
  // verifying, this client only reads a session (see whatWasPaid), while the
  // sender waits for an answer.
  const vonpay = new VonPayCheckout({ apiKey: vpSk, timeout: 10_000, maxRetries: 1 });
  let event;
  try {
    event = vonpay.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    // Log only err.message — passing the full err object to a structured
    // logger may serialize signature / HMAC bytes from the VonPayError's
    // diagnostic fields. We never want those in stdout.
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof TypeError) {
      // The SDK refused the SECRET (empty, an example value, or an API key),
      // before looking at the delivery. That is a setup problem on this
      // server, not a bad delivery: answer 500 so the sender retries, rather
      // than 400, which tells it to give up and drops the event.
      console.error(`Webhook secret for tenant ${tenant.id} refused by the SDK:`, message);
      return NextResponse.json({ error: "webhook_secret_not_configured" }, { status: 500 });
    }
    console.error(`Webhook signature verification failed for tenant ${tenant.id}:`, message);
    return NextResponse.json({ error: "invalid_signature" }, { status: 400 });
  }

  // ⛔ The verified event must name the tenant whose secret verified it. The
  // route chose that secret from the unverified body, so check the verified
  // field too, not only the peek.
  if (event.merchant_id !== peekedMerchantId || findTenantByVonPayMerchantId(event.merchant_id)?.id !== tenant.id) {
    console.error(`Webhook for tenant ${tenant.id} names another merchant; refused.`);
    return NextResponse.json({ error: "merchant_mismatch" }, { status: 400 });
  }

  // A "Send test event" delivery is signed and can carry a real order's ids: acknowledge it and do nothing else.
  if (event.test_event === true) {
    return NextResponse.json({ received: true });
  }

  // Idempotency — events can be retried by Von Payments; we should process
  // each unique event at most once. `event.id` (`vp_evt_*`) is unique per
  // outbound event. Do NOT compose a key from the rest of the payload: a
  // single money movement can emit more than one event, and a payload-derived
  // key can collapse two distinct events into one.
  //
  // ⛔ Key on the VERIFIED tenant as well as the event id. The signature proves
  // which tenant signed the event, not that its id is genuine: a tenant can
  // sign an event that carries ANOTHER tenant's real `vp_evt_*` id (ids show
  // up in dashboards and logs). Keyed on the id alone, that forged event would
  // be recorded first, and the victim's genuine delivery then dropped as a
  // duplicate. With the tenant in the key, one tenant cannot touch another's.
  const eventKey = `${tenant.id}:${event.id}`;
  const claim = claimEvent(eventKey);
  if (claim === "handled") {
    console.log(`Duplicate webhook ${eventKey} for tenant ${tenant.id} — skipping`);
    return NextResponse.json({ received: true, deduped: true });
  }
  if (claim === "handling") {
    // Another delivery of this event is being handled right now. 5xx, not
    // 200: if that handling fails, this event must still be retried. The
    // retry finds it handled (200) or free to run again.
    return NextResponse.json({ error: "event_in_progress" }, { status: 503 });
  }

  try {
    await handle(vonpay, tenant, event);
  } catch (err) {
    // OUR handler failed (a database write, or the session read, say). Give
    // the claim back and answer 500, so the redelivery runs it again.
    releaseEvent(eventKey);
    console.error(`[${tenant.name}] webhook handler failed:`, err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "handler_failed" }, { status: 500 });
  }

  // ⛔ Record the event as handled only now, after it was processed without
  // throwing. See `claimEvent`.
  finishEvent(eventKey);

  // Ack with a bare 200 — the delivery engine only needs to know we received
  // it. Don't echo the internal tenant id back to a third party.
  return NextResponse.json({ received: true });
}

type VerifiedEvent = ReturnType<VonPayCheckout["webhooks"]["constructEvent"]>;

/**
 * Step 5: process the event for the right tenant. This is where the platform
 * updates its own data model — mark the order paid, send a receipt, post to
 * the merchant's outbound webhook, etc. Throws when a write or the session
 * read fails.
 *
 * Session IDs are deep-link tokens — keep them out of general application
 * logs and only surface in systems with the same trust boundary as the API
 * key itself.
 */
async function handle(vonpay: VonPayCheckout, tenant: Tenant, event: VerifiedEvent): Promise<void> {
  console.log(`[${tenant.name}] webhook received: ${event.type}`);

  // ⚠️ These are `charge.*`, not `session.*`. `session.*` can be subscribed,
  // but it is sent only for a payment on the checkout page Von Payments hosts,
  // and `charge.*` is sent for that payment too. A tenant's payment can come
  // through any path, so fulfil from `charge.*` only: it covers every path,
  // and handling both families would fulfil a hosted-page order twice.
  switch (event.type) {
    case "charge.succeeded": {
      // Buyer actually paid. Find the order on YOUR side, for THIS tenant only.
      const sessionId = event.data.session_id;
      const order = orderOfTenant(tenant.id, sessionId);
      if (!sessionId || !order) {
        // Not an order this tenant created here, or one this server no longer
        // holds (it restarted, or freed the order long after its session
        // expired): do not touch anything. Still ack (200), since a redelivery
        // cannot change the answer. ⚠ The buyer may have paid, so a person
        // checks the payment and fulfils or refunds it.
        console.warn(`[${tenant.name}] ${event.type} ${event.id} for no order of this tenant — ignored; check this payment by hand`);
        break;
      }
      // ⛔ A LATE payment that Von Payments already refunded in full: it
      // arrived after this checkout was closed as not paid, and the buyer got
      // the money back. Never fulfil on it, and leave the order as it is: a
      // payment the buyer made another way is a different event.
      if (event.data.late_payment_auto_refunded === true) {
        console.warn(`[${tenant.name}] order ${order.orderId}: a late payment was refunded automatically; not fulfilled, order unchanged`);
        break;
      }
      // ⛔ Check what was paid against the order before fulfilling. A payment
      // for another amount or currency is not this order as priced, and a
      // payment whose amount nobody can tell is not either: hold it for a
      // person.
      const { amount, currency } = await whatWasPaid(vonpay, sessionId, event.data);
      if (amount === null || currency === null) {
        if (order.status === undefined || order.status === "failed") order.status = "needs_review";
        console.error(`[${tenant.name}] order ${order.orderId}: neither the event nor the session says what was paid: held for review`);
        break;
      }
      if (amount !== order.amount || currency.toUpperCase() !== order.currency.toUpperCase()) {
        // ⛔ A paid order stays paid: a second payment for another amount is a
        // possible double payment for a person to check, not a reason to undo
        // the first one.
        if (order.status === undefined || order.status === "failed") {
          order.status = "needs_review";
          console.error(`[${tenant.name}] order ${order.orderId} paid ${amount} ${currency}, expected ${order.amount} ${order.currency}: held for review`);
        } else {
          console.warn(`[${tenant.name}] order ${order.orderId} is ${order.status}: another payment of ${amount} ${currency} arrived; order unchanged, check for a double payment by hand`);
        }
        break;
      }
      // Only the delivery that moves the order to paid fulfils it (paid
      // already, or held for a person: nothing to do). Update your CRM's
      // `orders` row → status=paid and queue any downstream effects
      // (fulfillment, receipt, etc.) in the same transaction.
      // `event.data.transaction_id` is available here; pass it to your
      // systems but avoid logging it verbatim.
      // ⚠ If fulfilment fails after the order is marked paid, put the order back to
      // pending (or failed) in the same transaction, so the redelivery fulfils it.
      if (claimPaid(order)) console.log(`[${tenant.name}] order ${order.orderId} paid`);
      break;
    }
    case "charge.failed": {
      // Payment did not complete — do NOT fulfill. Same rule: only this
      // tenant's own order.
      const order = orderOfTenant(tenant.id, event.data.session_id);
      if (!order) {
        console.warn(`[${tenant.name}] ${event.type} for no order of this tenant — ignored`);
        break;
      }
      // Update your CRM's `orders` row → status=failed and surface it in your
      // platform UI. `event.data.failure_reason` is the buyer-safe explanation.
      // ⛔ A failure never undoes a payment: events arrive out of order.
      order.status ??= "failed";
      console.log(`[${tenant.name}] order ${order.orderId} failed`);
      break;
    }
    case "charge.late_payment_kept": {
      // Late money that the tenant kept: its automatic give-back failed, and
      // Von Payments recorded the tenant's decision to keep it. No money moves
      // on this event. Record it as kept against the payment
      // (`payment_intent_id`), for the tenant's books. An order still unpaid
      // here was paid after all, late: hold it for a person, who checks it and
      // fulfils it. ⛔ Do NOT refund it, and do not treat it as a new sale. If
      // the tenant did not mean to keep it, the tenant contacts Von Payments.
      // Same rule: only this tenant's own order. Finding it by `session_id` is
      // safe here: only an unpaid or failed order changes, and a paid one is
      // left alone. The SDK keys this event by `payment_intent_id`.
      const order = orderOfTenant(tenant.id, event.data.session_id);
      if (order !== undefined && (order.status === undefined || order.status === "failed")) {
        order.status = "needs_review";
        console.warn(`[${tenant.name}] order ${order.orderId}: a late payment for it was kept; held for review: record it and fulfil the order; do not refund it`);
      }
      break;
    }
    case "charge.refunded":
      // Update your CRM's order/transaction → refunded. Look the order up the
      // same way (`orderOfTenant`): only this tenant's own order.
      //
      // ⚠️ Read `refund_amount` (what THIS event moved) and
      // `amount_refunded_total` (running total), NOT `amount` or `is_partial`.
      // Those two are ambiguous across payment connectors on a SECOND partial
      // refund — some report this refund's delta, some the cumulative total.
      // Compare `amount_refunded_total` against `original_charge_amount`.
      //
      // ⛔ `reason: "abandoned_payment_reversed"` (and `late_payment_auto_refunded:
      // true`) is Von Payments giving back a LATE payment by itself. No sale was
      // refunded: do not cancel or refund the order on it.
      break;
    case "refund.failed":
      // A refund could NOT be completed — no money moved on this event. Put
      // the order back into a "refund owed" state and alert someone; nothing
      // retries this for you. `reason_code` is `refund_declined` (terminal) or
      // `refund_unresolved` (no provider response — the true state is unknown,
      // so do NOT assume the buyer was not paid).
      break;
    default:
      // Unknown event type — ack 200 but take no action.
      break;
  }
}

/**
 * What a `charge.succeeded` paid. An event from an older server can leave
 * `amount` or `currency` out; then read the session from the API with the
 * tenant's key, which says what it charges. A field neither one gives is null:
 * the caller holds the order, never fulfils it. A read that fails throws, so
 * the delivery is answered 500 and retried.
 */
async function whatWasPaid(
  vonpay: VonPayCheckout,
  sessionId: string,
  data: { amount: number | null; currency: string | null },
): Promise<{ amount: number | null; currency: string | null }> {
  let amount = typeof data.amount === "number" ? data.amount : null;
  let currency = typeof data.currency === "string" ? data.currency : null;
  if (amount === null || currency === null) {
    const session = await vonpay.sessions.get(sessionId);
    amount ??= typeof session.amount === "number" ? session.amount : null;
    currency ??= typeof session.currency === "string" ? session.currency : null;
  }
  return { amount, currency };
}
