/**
 * Saved cards + merchant-initiated (MIT) charges — Node sample.
 *
 * Demonstrates the full server-side "save a card, then rebill it" lifecycle
 * against the Vonpay Checkout API, using only typed SDK methods:
 *
 *   1. Read `capabilities.get()` and confirm `supportedOperations.mit`. MIT
 *      is processor-gated — branch on the matrix, never hard-code.
 *   2. Vault a reusable payment-method token with
 *      `setupForFutureUse: "off_session"`. Off-session consent is REQUIRED
 *      before any merchant-initiated charge will succeed.
 *   3. Run the cardholder-initiated anchor charge (CIT) — the first intent in
 *      the chain, where the buyer was present and gave consent. This intent's
 *      `vpi_*` id becomes the `originalTransactionId` for every later MIT.
 *   4. Run a merchant-initiated recurring charge (MIT) — a subscription
 *      renewal driven by your scheduler, with the `mit` block anchored on the
 *      CIT id.
 *
 * Single-script demo: it runs once and exits. There is no hosted-checkout
 * redirect here — the merchant server drives the whole lifecycle.
 *
 * SDK surface: every call below is a typed method on `@vonpay/checkout-node`
 * (2.x): `capabilities.get`, `tokens.create`, `paymentIntents.create`
 * (incl. the `mit` block). No raw fetch, no hand-rolled HMAC.
 */
import { randomUUID } from "node:crypto";
import {
  VonPayCheckout,
  VonPayError,
  type Capabilities,
  type CreatePaymentIntentParams,
  type PaymentIntent,
  type Token,
} from "@vonpay/checkout-node";

// A renewal in one of these statuses failed or ended: no money was taken.
// Every other status that is not "succeeded" has no result yet.
const RENEWAL_FAILED_STATUSES: readonly string[] = ["failed", "voided", "cancelled"];

const SECRET_KEY = process.env["VON_PAY_SECRET_KEY"];
if (!SECRET_KEY) {
  console.error(
    "VON_PAY_SECRET_KEY is required. Copy .env.example to .env and paste your sandbox key.",
  );
  process.exit(2);
}

// The SDK targets production by default; a `vp_sk_test_*` key runs in sandbox
// mode there (no separate host). Override VON_PAY_BASE_URL only if support
// directs you elsewhere.
const BASE_URL =
  process.env["VON_PAY_BASE_URL"]?.replace(/\/+$/, "") ??
  "https://checkout.vonpay.com";

const vonpay = new VonPayCheckout({ apiKey: SECRET_KEY, baseUrl: BASE_URL });

// Where the buyer's bank sends the buyer back if it asks for a 3-D Secure check
// on the anchor charge (the buyer is present for that one; a sandbox runs the
// check on every card payment). Point it at a page on YOUR site that reads the
// payment from the API (see the payment-intents-3ds sample). A live key needs
// an https address; a test key also takes http://localhost. Not sent on the
// merchant-initiated renewal: no buyer is there to be sent anywhere.
const RETURN_URL = process.env["VON_PAY_RETURN_URL"]?.trim() || "http://localhost:3000/payment-return";

// The card to save, as your payment provider's own reference for it — e.g. the
// vault handle your browser card form returns on submit. Nothing is made up for
// you in test mode: a test key runs on your sandbox account's payment provider
// test environment and needs exactly what that provider needs live. Providers
// that require one refuse `tokens.create` without it (400 validation_error).
const PROVIDER_REFERENCE = process.env["VON_PAY_PROVIDER_REFERENCE"]?.trim() || undefined;

/** Pretty-print a VonPayError (or any thrown value) with the fields worth keeping. */
function logError(label: string, err: unknown): void {
  if (err instanceof VonPayError) {
    // VonPayError carries the machine-readable code, HTTP status, the
    // X-Request-Id for support tickets, and — on a 4xx lifecycle rejection —
    // currentStatus + rejectReason so you can branch without a follow-up call.
    console.error(`[${label}] VonPayError`, {
      code: err.code,
      status: err.status,
      requestId: err.requestId,
      currentStatus: err.currentStatus,
      rejectReason: err.rejectReason,
      message: err.message,
    });
    return;
  }
  if (err instanceof Error) {
    console.error(`[${label}] Error`, { message: err.message });
    return;
  }
  console.error(`[${label}] non-Error thrown`, {
    type: typeof err,
    value: String(err),
  });
}

async function main(): Promise<void> {
  // A single run id keeps idempotency keys + metadata correlated across the
  // four steps. Re-running the script gives you a fresh run id (fresh chain).
  const runId = randomUUID();
  const subscriptionId = `sub_${runId}`;
  // Declared ONCE and reused by the vault call and BOTH charges. It was
  // previously inlined at the vault call only, and the two charges omitted it
  // entirely — see the note at `anchorParams`.
  const buyerId = `buyer_${runId}`;

  console.log("saved-cards-mit sample", { baseUrl: BASE_URL, runId });

  // ── Step 1: capability gate ────────────────────────────────────────────
  // MIT is processor-gated. Read the matrix once and branch on it — don't
  // assume every connected processor supports merchant-initiated charges.
  let caps: Capabilities;
  try {
    caps = await vonpay.capabilities.get();
  } catch (err) {
    logError("capabilities", err);
    process.exit(1);
  }

  const mitSupported = caps.supportedOperations.mit;
  console.log("capabilities", {
    mit: mitSupported,
    networkTokens: caps.supportedOperations.networkTokens,
  });

  // ── Step 2: vault a reusable card ──────────────────────────────────────
  // `setupForFutureUse: "off_session"` captures the buyer's consent to be
  // charged when they are NOT present. This is mandatory for MIT — a token
  // vaulted single-use (omitted) or "on_session" is rejected with
  // `payment_method_consent_missing` on the MIT charge.
  //
  // The card itself comes from `providerReference` (the vault handle your
  // browser card form returned) — see PROVIDER_REFERENCE above and the README.
  // Test and live keys work the same way here; nothing is auto-created.
  let token: Token;
  try {
    token = await vonpay.tokens.create(
      {
        buyerId,
        ...(PROVIDER_REFERENCE ? { providerReference: PROVIDER_REFERENCE } : {}),
        setupForFutureUse: "off_session",
        metadata: { sample: "saved-cards-mit", subscription_id: subscriptionId },
      },
      { idempotencyKey: `token-${runId}` },
    );
    console.log("vaulted card", {
      id: token.id,
      status: token.status,
      setupForFutureUse: token.setupForFutureUse,
      // Each card field can be null: the details come from the payment
      // provider, and when they cannot be read the card is still saved but
      // nothing is filled in for you. Show "unknown" instead of "null".
      card: token.card
        ? `${token.card.brand ?? "unknown brand"} •••• ${token.card.last4 ?? "unknown"} (${token.card.expMonth ?? "??"}/${token.card.expYear ?? "????"})`
        : "unknown",
    });
  } catch (err) {
    logError("tokens.create", err);
    process.exit(1);
  }

  if (token.setupForFutureUse !== "off_session") {
    // Defensive: if the vault row didn't land off-session, MIT will be
    // rejected downstream. Surface it now rather than chasing a 422 later.
    console.error(
      "token was not vaulted off-session — MIT charges will be rejected with payment_method_consent_missing",
      { id: token.id, setupForFutureUse: token.setupForFutureUse },
    );
    process.exit(1);
  }

  // ── Step 3: cardholder-initiated anchor charge (CIT) ───────────────────
  // The buyer is present here (e.g. the checkout where they subscribed). This
  // is the first intent in the chain — it captures cardholder consent and its
  // id becomes the anchor for every later merchant-initiated renewal.
  let anchor: PaymentIntent;
  try {
    const anchorParams: CreatePaymentIntentParams = {
      amount: 2999,
      currency: "USD",
      captureMethod: "automatic",
      // Charge the card we just vaulted. This is what makes it a saved-card
      // charge — without `payment_method` the intent has no instrument to bill.
      paymentMethod: { id: token.id },
      // ⛔ SEND THIS ON EVERY CHARGE AGAINST A SAVED CARD. The SDK's own docs
      // for this field: "This is a protection, and it only applies when you
      // send it." The server requires it to match the buyer the card was saved
      // for and returns 404 payment_method_not_found on a mismatch — which is
      // what stops a stored card being billed to the WRONG customer.
      //
      // The realistic failure this catches is a billing job that joins the
      // wrong token to the wrong subscriber. Nothing rejects that charge unless
      // this field is present.
      buyerId,
      // The buyer is present for this charge, so the bank may ask for a 3-D
      // Secure check: always send where to bring them back.
      returnUrl: RETURN_URL,
      metadata: {
        sample: "saved-cards-mit",
        subscription_id: subscriptionId,
        flow: "cardholder_initiated_anchor",
      },
    };
    anchor = await vonpay.paymentIntents.create(anchorParams, {
      idempotencyKey: `${subscriptionId}-anchor`,
    });
    console.log("anchor charge (CIT)", {
      id: anchor.id,
      status: anchor.status,
      amount: anchor.amount,
      currency: anchor.currency,
      declineCode: anchor.declineCode,
    });
  } catch (err) {
    logError("paymentIntents.create (anchor)", err);
    process.exit(1);
  }

  // The MIT chain must anchor on a SUCCEEDED cardholder-initiated intent. If
  // the anchor didn't settle (decline, 3DS pending, or still processing at the
  // card processor), there's nothing to rebill against yet — stop here rather
  // than tagging a broken chain.
  if (anchor.status !== "succeeded") {
    console.error(
      "anchor intent did not succeed (declined, waiting on 3DS, or still processing) — cannot anchor an MIT chain on it",
      {
        id: anchor.id,
        status: anchor.status,
        declineCode: anchor.declineCode,
        nextAction: anchor.nextAction,
      },
    );
    process.exit(1);
  }

  // ── Step 4: merchant-initiated recurring charge (MIT) ──────────────────
  // This is the renewal your scheduler fires N days later with the buyer
  // absent. The `mit` block tags it for scheme-level stored-credential
  // compliance and anchors it to the CIT id from step 3.
  if (!mitSupported) {
    // Payment providers without MIT enabled report `mit: false` — on a test
    // key too, since a sandbox reports its own provider's matrix. We don't
    // fake a renewal — we tell you exactly why it's skipped and what to do.
    console.log("skipping MIT renewal — supportedOperations.mit is false", {
      hint: "This account's payment provider reports mit:false. Use a payment provider with MIT support enabled to run the renewal.",
      anchorTransactionId: anchor.id,
    });
    console.log("done (anchor + saved card only)");
    return;
  }

  let renewal: PaymentIntent;
  try {
    // ⛔ In your billing job, the amount, currency, saved card and buyer come
    // from YOUR subscription row (the price the customer agreed to, the card
    // and buyer saved with it), never from a request or a queue message. The
    // sample uses fixed values because it has no subscription table.
    const renewalParams: CreatePaymentIntentParams = {
      amount: 2999,
      currency: "USD",
      captureMethod: "automatic",
      // Same vaulted card as the anchor — rebilled off-session.
      paymentMethod: { id: token.id },
      // The buyer match matters MORE here than on the anchor: this is the
      // unattended path. No cardholder is present to notice a wrong-customer
      // charge, and this is the call a merchant's billing job makes in a loop.
      buyerId,
      mit: {
        initiator: "merchant",
        reason: "recurring",
        // The anchor: the first (cardholder-initiated) intent in the chain.
        originalTransactionId: anchor.id,
      },
      metadata: {
        sample: "saved-cards-mit",
        subscription_id: subscriptionId,
        flow: "merchant_initiated_renewal",
        cycle_id: `${subscriptionId}-cycle-2`,
      },
    };
    renewal = await vonpay.paymentIntents.create(renewalParams, {
      // Deterministic key tied to the billing cycle — a retried renewal job
      // collapses to one charge instead of double-billing the customer.
      idempotencyKey: `${subscriptionId}-cycle-2`,
    });
    console.log("renewal charge (MIT)", {
      id: renewal.id,
      status: renewal.status,
      amount: renewal.amount,
      currency: renewal.currency,
      declineCode: renewal.declineCode,
    });
  } catch (err) {
    logError("paymentIntents.create (MIT renewal)", err);
    process.exit(1);
  }

  // Only a failed or ended renewal starts dunning.
  if (RENEWAL_FAILED_STATUSES.includes(renewal.status)) {
    console.error("renewal failed — run your dunning flow", {
      id: renewal.id,
      status: renewal.status,
      declineCode: renewal.declineCode,
    });
    process.exit(1);
  }

  if (renewal.status !== "succeeded") {
    // Never fulfil, charge again or start dunning on a status you do not
    // recognise. Wait for the webhook. `processing` is the case today: the
    // card processor is still deciding, so it is not failed. Record the id and
    // reconcile on the webhook; do not mark the subscription paid or past due.
    console.log("renewal result not known yet — wait for the webhook, do not charge again", {
      id: renewal.id,
      status: renewal.status,
    });
    process.exit(0);
  }

  console.log("done", {
    savedCard: token.id,
    anchorTransactionId: anchor.id,
    renewalTransactionId: renewal.id,
  });
}

main().catch((err: unknown) => {
  logError("main", err);
  process.exit(1);
});
