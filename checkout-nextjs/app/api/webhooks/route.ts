import { NextRequest, NextResponse } from "next/server";
import { VonPayCheckout } from "@vonpay/checkout-node";
import { claimEvent, claimPaid, finishEvent, getOrderBySession, releaseEvent } from "@/lib/orders";

const apiKey = process.env.VON_PAY_SECRET_KEY!;
// Shorter than the SDK's defaults (30 s a try, 2 retries): this client only
// reads a session (see whatWasPaid), while the sender waits for an answer.
const vonpay = new VonPayCheckout({ apiKey, timeout: 10_000, maxRetries: 1 });

// The placeholder value .env.example ships with. It is not a secret.
const PLACEHOLDER_WEBHOOK_SECRET = "whsec_your_endpoint_signing_secret";

/**
 * Per-endpoint webhook signing secret (whsec_…), shown once when you create
 * the webhook endpoint. This is NOT your API key. Returns null when it is
 * missing or still the placeholder: verifying against either would let a
 * forged delivery through (an empty or published key is no secret), so the
 * handler refuses instead.
 */
function webhookSecret(): string | null {
  const secret = process.env.VON_PAY_WEBHOOK_SECRET?.trim();
  if (!secret || secret === PLACEHOLDER_WEBHOOK_SECRET) return null;
  return secret;
}

// A real delivery is a few kilobytes. Refuse anything larger BEFORE reading it
// into memory: the signature cannot be checked until the whole body is read,
// so without a cap anyone can make this route buffer as much as they send.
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
  const secret = webhookSecret();
  if (secret === null) {
    console.error(
      "VON_PAY_WEBHOOK_SECRET is not set, or is still the .env.example placeholder. " +
        "Set it to your endpoint's whsec_… signing secret. Refusing this delivery.",
    );
    // 500, not 4xx: the delivery is fine; this server is not configured yet.
    // The sender retries, and the retry succeeds once the secret is set.
    return NextResponse.json({ error: "webhook_secret_not_configured" }, { status: 500 });
  }

  const body = await readCappedBody(req);
  if (body === null) {
    return NextResponse.json({ error: "Body too large" }, { status: 413 });
  }
  // The signed timestamp lives inside the signature header (t=,v1=) — there
  // is no separate timestamp header.
  const signature = req.headers.get("x-vonpay-signature");

  if (!signature) {
    return NextResponse.json({ error: "Missing signature header" }, { status: 400 });
  }

  let event;
  try {
    event = vonpay.webhooks.constructEvent(body, signature, secret);
  } catch (err) {
    // Log only err.message — passing the full err object to a structured
    // logger may serialize signature / HMAC bytes from the
    // VonPayError's diagnostic fields. We never want those in stdout.
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof TypeError) {
      // The SDK refused the SECRET (empty, an example value, or an API key),
      // before looking at the delivery. That is a setup problem on this
      // server, not a bad delivery: answer 500 so the sender retries, rather
      // than 400, which tells it to give up and drops the event.
      console.error("Webhook signing secret refused by the SDK:", message);
      return NextResponse.json({ error: "webhook_secret_not_configured" }, { status: 500 });
    }
    console.error("Webhook verification failed:", message);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // A "Send test event" delivery is signed and can carry a real order's ids: acknowledge it and do nothing else.
  if (event.test_event === true) {
    return NextResponse.json({ received: true });
  }

  // Claim `event.id` (`vp_evt_*`, unique per outbound event) BEFORE acting
  // on it. A redelivery (after a timeout or a 5xx, or a manual resend)
  // carries the same id.
  const claim = claimEvent(event.id);
  if (claim === "handled") {
    // Handled already: acknowledge it with 200 and do nothing else.
    return NextResponse.json({ received: true, deduped: true });
  }
  if (claim === "handling") {
    // Another delivery of this event is being handled right now. 5xx, not
    // 200: if that handling fails, this event must still be retried. The
    // retry finds it handled (200) or free to run again.
    return NextResponse.json({ error: "event_in_progress" }, { status: 503 });
  }

  // Branch on event type. `charge.succeeded` is the event that means the buyer
  // actually paid; do NOT fulfill orders on `charge.failed`. Session IDs
  // are deep-link tokens — keep them out of general application logs and only
  // surface in systems with the same trust boundary as the API key itself.
  //
  // ⚠️ Fulfil from `charge.*`, not `session.succeeded`. `session.succeeded` can
  // be subscribed, but it is sent only for a payment on the checkout page Von
  // Payments hosts, and `charge.succeeded` is sent for that payment too: handle
  // one family only, or the order is fulfilled twice. `charge.*` covers every
  // payment path.
  try {
    switch (event.type) {
      case "charge.succeeded": {
        // Find YOUR order for this session. No order: not a checkout this
        // server started, or one it no longer holds (it restarted, or freed
        // the order long after its session expired). Acknowledge: a retry
        // cannot make the order appear. ⚠ The buyer may have paid, so a person
        // checks it: `sessions.get(session_id)` returns the metadata you set
        // (`order_id`), then they fulfil or refund it.
        const sessionId = event.data.session_id;
        const order = sessionId ? getOrderBySession(sessionId) : undefined;
        if (!sessionId || !order) {
          console.warn(`Webhook ${event.type} ${event.id}: no order for this session; nothing fulfilled. Check this payment by hand.`);
          break;
        }
        // ⛔ A LATE payment that Von Payments already refunded in full: it
        // arrived after this checkout was closed as not paid, and the buyer
        // got the money back. Never fulfil on it, and leave the order as it
        // is: a payment the buyer made another way is a different event.
        if (event.data.late_payment_auto_refunded === true) {
          console.warn(`Order ${order.orderId}: a late payment was refunded automatically. Not fulfilled; order unchanged.`);
          break;
        }
        // ⛔ Check what was paid against the order before fulfilling. A
        // payment for another amount or currency is not this order as priced,
        // and a payment whose amount nobody can tell is not either: hold it
        // for a person.
        const { amount, currency } = await whatWasPaid(sessionId, event.data);
        if (amount === null || currency === null) {
          if (order.status === "pending" || order.status === "failed") order.status = "needs_review";
          console.error(`Order ${order.orderId}: a payment arrived, and neither the event nor the session says its amount and currency. Not fulfilled.`);
          break;
        }
        if (amount !== order.amount || currency.toUpperCase() !== order.currency) {
          // ⛔ A paid order stays paid: a second payment for another amount is
          // a possible double payment for a person to check, not a reason to
          // undo the first one.
          if (order.status === "pending" || order.status === "failed") {
            order.status = "needs_review";
            console.error(`Order ${order.orderId}: paid ${amount} ${currency}, expected ${order.amount} ${order.currency}. Not fulfilled.`);
          } else {
            console.warn(`Order ${order.orderId} is ${order.status}: another payment of ${amount} ${currency} arrived. Order unchanged; check for a double payment by hand.`);
          }
          break;
        }
        // Only the delivery that moves the order to paid fulfils it. Paid
        // already, or held for a person: nothing to do.
        if (claimPaid(order)) {
          // Replace this with your order-fulfillment logic (ship, send the
          // receipt), queued in the same transaction that marks the order
          // paid. Pass `event.data.transaction_id` to your fulfillment system
          // but avoid logging it verbatim.
          // ⚠ If fulfilment fails after the order is marked paid, put the order back to
          // pending (or failed) in the same transaction, so the redelivery fulfils it.
          console.log(`Order ${order.orderId} paid.`);
        }
        break;
      }
      case "charge.failed": {
        // Payment did not complete — do not fulfill.
        // `event.data.failure_reason` is the buyer-safe explanation.
        // ⛔ A failure never undoes a payment: events arrive out of order, and
        // a declined first attempt can land after the payment that went through.
        const order = event.data.session_id ? getOrderBySession(event.data.session_id) : undefined;
        if (order?.status === "pending") order.status = "failed";
        break;
      }
      case "charge.late_payment_kept": {
        // Late money that you kept: its automatic give-back failed, and Von
        // Payments recorded your decision to keep it. No money moves on this
        // event. Record it as kept against the payment (`payment_intent_id`),
        // for your books. An order still unpaid here was paid after all, late:
        // hold it for a person, who checks it and fulfils it. ⛔ Do NOT refund
        // it yourself, and do not treat it as a new sale. If you did not mean
        // to keep it, contact Von Payments. A paid order stays paid.
        // Finding the order by `session_id` is safe here: only a pending or
        // failed order changes, and a paid one is left alone. The SDK keys
        // this event by `payment_intent_id`.
        const order = event.data.session_id ? getOrderBySession(event.data.session_id) : undefined;
        if (order?.status === "pending" || order?.status === "failed") {
          order.status = "needs_review";
          console.warn(`Order ${order.orderId}: a late payment for it was kept. Held for a person: record it and fulfil the order; do not refund it.`);
        }
        break;
      }
      default:
        // Unknown event type — accept the webhook (ack 200) but take no action.
        break;
    }
  } catch (err) {
    // OUR handler failed (a database write, or the session read, say). Give
    // the claim back and answer 500, so the retry runs the handler again.
    releaseEvent(event.id);
    console.error("Webhook handler failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Handler failed" }, { status: 500 });
  }

  // Record the event as handled only now, after it was processed without throwing.
  finishEvent(event.id);
  return NextResponse.json({ received: true });
}

/**
 * What a `charge.succeeded` paid. An event from an older server can leave
 * `amount` or `currency` out; then read the session from the API, which says
 * what it charges. A field neither one gives is null: the caller holds the
 * order, never fulfils it. A read that fails throws, so the delivery is
 * answered 500 and retried.
 */
async function whatWasPaid(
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
