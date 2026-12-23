/**
 * Server-side payment intent flow — auth → capture → partial refund → idempotency replay.
 *
 * Demonstrates the manual-capture lifecycle for the Vonpay Checkout API:
 *   1. Create a manual-capture intent (authorizes funds, does not settle) on a
 *      saved card, with the buyer it was saved for and a return URL.
 *   2. Capture the full authorized amount, then wait until the payment reads
 *      `succeeded` (a capture can first read `captured`: still pending at the
 *      processor, and it can still fail).
 *   3. Issue a partial refund — only once the payment has succeeded.
 *   4. Replay step 1 with the same Idempotency-Key — server returns the
 *      original intent, not a duplicate.
 *
 * Every step runs through the typed SDK surface — `paymentIntents.create`,
 * `paymentIntents.capture`, and `refunds.create` — and threads an
 * `idempotencyKey` through the request options so retries collapse cleanly.
 */
import { randomUUID } from "node:crypto";
import {
  VonPayCheckout,
  VonPayError,
  type CreatePaymentIntentParams,
  type PaymentIntent,
  type Refund,
} from "@vonpay/checkout-node";

const SECRET_KEY = process.env["VON_PAY_SECRET_KEY"];
if (!SECRET_KEY) {
  console.error(
    "VON_PAY_SECRET_KEY is required. Copy .env.example to .env and paste your sandbox key.",
  );
  process.exit(2);
}

// The API host. The SDK targets production by default; a `vp_sk_test_*` key
// runs in sandbox mode there.
const API_BASE_URL =
  process.env["VON_PAY_BASE_URL"]?.replace(/\/+$/, "") ??
  "https://checkout.vonpay.com";

const vonpay = new VonPayCheckout({ apiKey: SECRET_KEY, baseUrl: API_BASE_URL });

// Where the buyer's bank sends the buyer back if it asks for a 3-D Secure
// check. A card payment can pause for one at any time (a sandbox runs it on
// every card payment), so always send it. Point it at a page on YOUR site that
// reads the payment from the API (see the payment-intents-3ds sample). A live
// key needs an https address; a test key also takes http://localhost.
const RETURN_URL = process.env["VON_PAY_RETURN_URL"]?.trim() || "http://localhost:3000/payment-return";

// The saved card to charge (`vp_pmt_test_*` on a test key). Nothing is made up
// for you in test mode: a test key runs on your sandbox account's payment
// provider test environment, exactly like live. Without a card, some providers
// refuse the create (`payment_method_required`) and others return
// `requires_payment_method` for a front end to complete, so the script stops
// before capture. To run the whole flow, save a card first (the saved-cards-mit
// sample shows `tokens.create`) and put its token here.
const PAYMENT_METHOD_ID = process.env["VON_PAY_PAYMENT_METHOD"]?.trim() || undefined;

// ⛔ The buyer that card was saved for (the `buyerId` you passed to
// tokens.create). Sent on every charge of a saved card: the API answers 404
// payment_method_not_found when the card was saved for someone else, which is
// what stops a stored card being billed to the wrong customer. In a real app
// both come from YOUR records for the customer, never from a request.
const BUYER_ID = process.env["VON_PAY_BUYER_ID"]?.trim() || undefined;
if (PAYMENT_METHOD_ID && !BUYER_ID) {
  console.error(
    "VON_PAY_BUYER_ID is required with VON_PAY_PAYMENT_METHOD: set it to the buyerId the card was saved for.",
  );
  process.exit(2);
}

// How long step 2 waits for a capture to settle: a few reads, a short pause
// between them. Past that, the script stops without refunding.
const SETTLE_READS = 10;
const SETTLE_PAUSE_MS = 2_000;

/**
 * Log an error from any step in the lifecycle.
 *
 * `VonPayError` carries everything you need to triage a failure without a
 * follow-up retrieve:
 *   - `code` / `status` — machine-readable error code + HTTP status
 *   - `requestId` — paste this when filing a support ticket
 *   - `currentStatus` + `rejectReason` — populated on `422 invalid_transition`
 *     from the lifecycle endpoints (capture / void / refund), so you can branch
 *     (e.g. void → refund) without round-tripping a failed call
 *   - `nextAction` — programmatic decision helper (fix_input / wait_and_retry / …)
 */
function logError(label: string, err: unknown): void {
  if (err instanceof VonPayError) {
    console.error(`[${label}] VonPayError`, {
      code: err.code,
      status: err.status,
      requestId: err.requestId,
      currentStatus: err.currentStatus,
      rejectReason: err.rejectReason,
      nextAction: err.nextAction,
      message: err.message,
    });
    return;
  }
  if (err instanceof Error) {
    console.error(`[${label}] Error`, { message: err.message });
    return;
  }
  console.error(`[${label}] non-Error thrown`, { type: typeof err, value: String(err) });
}

async function main(): Promise<void> {
  const runId = randomUUID();
  const createKey = `pi-create-${runId}`;
  const captureKey = `pi-capture-${runId}`;
  const refundKey = `pi-refund-${runId}`;

  console.log("payment-intents-node sample", { baseUrl: API_BASE_URL, runId });

  // Built once: the replay in step 4 must send the same body with the same key.
  const createParams: CreatePaymentIntentParams = {
    amount: 2500,
    currency: "USD",
    captureMethod: "manual",
    ...(PAYMENT_METHOD_ID ? { paymentMethod: { id: PAYMENT_METHOD_ID }, buyerId: BUYER_ID } : {}),
    returnUrl: RETURN_URL,
    metadata: { sample: "payment-intents-node", run_id: runId },
  };

  let intent: PaymentIntent;
  try {
    intent = await vonpay.paymentIntents.create(createParams, { idempotencyKey: createKey });
    console.log("created", {
      id: intent.id,
      status: intent.status,
      captureMethod: intent.captureMethod,
      amount: intent.amount,
      currency: intent.currency,
    });
  } catch (err) {
    logError("create", err);
    process.exit(1);
  }

  // The bank wants a 3-D Secure check. A script cannot show it: in a web app
  // you redirect the buyer's browser to this link (see payment-intents-3ds).
  // ⚠ The link is sensitive: whoever opens it can answer the bank's check for
  // this payment. Print it only on your own machine; never log it in a web app.
  if (intent.status === "requires_action" && intent.nextAction?.type === "redirect_to_url") {
    console.error("the bank asked for a 3-D Secure check — open this link in a browser, then read the payment. The link is sensitive: do not share it or keep it in logs", {
      id: intent.id,
      challengeUrl: intent.nextAction.redirectToUrl.url,
    });
    process.exit(1);
  }

  // The capture endpoint requires `authorized`. If the create returned
  // anything else (a decline, `requires_payment_method` because no card was
  // given, `processing` while the processor decides), bail cleanly so the
  // operator can inspect rather than chasing a 422.
  if (intent.status !== "authorized") {
    console.error("create did not return authorized — aborting before capture", {
      id: intent.id,
      status: intent.status,
      declineCode: intent.declineCode,
    });
    process.exit(1);
  }

  // Capture the full authorized amount. Omit the params object (or pass
  // `{ amountToCapture }`) for a partial capture — the server enforces that
  // remaining = authorized − previous captures.
  let captured: PaymentIntent;
  try {
    captured = await vonpay.paymentIntents.capture(intent.id, undefined, {
      idempotencyKey: captureKey,
    });
    console.log("captured", {
      id: captured.id,
      status: captured.status,
      amount: captured.amount,
    });
  } catch (err) {
    logError("capture", err);
    process.exit(1);
  }

  // ⛔ Refund only money that was taken. `captured` means the capture was sent
  // and the processor has not confirmed it: it can still fail, and there is
  // nothing to refund yet. Read the payment until it settles. A real app waits
  // for the payment_intent.succeeded webhook instead of reading in a loop.
  let status = captured.status;
  for (let read = 1; status === "captured" && read <= SETTLE_READS; read++) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_PAUSE_MS));
    try {
      ({ status } = await vonpay.paymentIntents.retrieve(intent.id));
    } catch (err) {
      logError("retrieve", err);
      process.exit(1);
    }
  }
  if (status !== "succeeded") {
    console.error("payment has not succeeded — not refunding", { id: intent.id, status });
    process.exit(1);
  }

  // Partial refund. Omit `amount` to refund the full remaining balance.
  let refund: Refund;
  try {
    refund = await vonpay.refunds.create(
      {
        paymentIntent: intent.id,
        amount: 500,
        reason: "customer_requested",
      },
      { idempotencyKey: refundKey },
    );
    console.log("refunded", {
      id: refund.id,
      paymentIntent: refund.paymentIntent,
      amount: refund.amount,
      status: refund.status,
    });
  } catch (err) {
    logError("refund", err);
    process.exit(1);
  }

  // Replay the create with the same Idempotency-Key. Server should return
  // the original intent verbatim — same id, no second authorization.
  let replay: PaymentIntent;
  try {
    replay = await vonpay.paymentIntents.create(createParams, { idempotencyKey: createKey });
  } catch (err) {
    logError("idempotency-replay", err);
    process.exit(1);
  }

  const replayMatched = replay.id === intent.id;
  console.log("idempotency-replay", {
    replayedId: replay.id,
    originalId: intent.id,
    matched: replayMatched,
  });
  if (!replayMatched) {
    console.error(
      "idempotency replay did not return the original intent — investigate",
    );
    process.exit(1);
  }

  console.log("done");
}

main().catch((err: unknown) => {
  logError("main", err);
  process.exit(1);
});
