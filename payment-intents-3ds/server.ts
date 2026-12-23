/**
 * Server-side 3D Secure (3DS / SCA) handling for the Payment Intents API.
 *
 * This is the SERVER-DRIVEN path. The buyer's bank decides whether to
 * challenge — you don't. When it does, the payment intent comes back with
 * `status: "requires_action"` and a `next_action` that points at the issuer's
 * challenge page. The only correct move is a TOP-LEVEL browser redirect to that
 * URL (banks block their challenge inside an iframe). After the challenge, the
 * terminal outcome is confirmed by a `payment_intent.succeeded` /
 * `payment_intent.failed` webhook — never by the buyer's browser.
 *
 * Flow demonstrated:
 *   POST /orders       Start an order (the page at / does this for you).
 *   POST /charge       Create a manual-capture intent against the saved card,
 *                      for that order, from the browser that started it.
 *                      Branch on status:
 *                        requires_action → redirect the buyer to the 3DS URL
 *                        authorized      → no challenge; capture immediately
 *                        failed          → surface the decline
 *                        anything else   → pending: wait for the webhook
 *                                          (`captured` too: the capture was
 *                                          sent and the processor has not
 *                                          confirmed it yet)
 *                      A second /charge on an order that holds or took money,
 *                      or whose result is not known yet, answers 409.
 *   GET  /3ds/return   Where the issuer sends the buyer back. Reads the payment
 *                      from the API and, in the browser that started the
 *                      order, captures it if the money is held. It never
 *                      fulfills: that waits for the webhook.
 *   POST /webhooks     Verify the signature, answer 200 at once, then act on
 *                      payment_intent.* to confirm the post-challenge terminal
 *                      state and update the order. payment_intent.authorized
 *                      also starts the capture of a payment that passed the
 *                      bank's check.
 *
 * Written against @vonpay/checkout-node 4.x — 4.17.0 or later. 2.5.0 is the
 * first release that types `returnUrl` on `paymentIntents.create`, and 2.7.0
 * the first that types `test_event` on webhook events. Every field
 * this sample sends and reads is on the SDK's typed surface: no casts, no local
 * type bridges.
 */
import { randomUUID } from "node:crypto";
import express, { type Request, type Response } from "express";
import {
  VonPayCheckout,
  VonPayError,
  type CreatePaymentIntentParams,
  type PaymentIntent,
  type WebhookEvent,
} from "@vonpay/checkout-node";

// ─── Config ─────────────────────────────────────────────────────────────
const port = parseInt(process.env.PORT ?? "3000", 10);

const apiKey = process.env.VON_PAY_SECRET_KEY;
if (!apiKey) {
  console.error(
    "VON_PAY_SECRET_KEY is required. Copy .env.example to .env and paste your sandbox key.",
  );
  process.exit(2);
}

// ⛔ Test keys only: there is no sign-in, and /charge charges a saved card.
if (!apiKey.startsWith("vp_sk_test_")) {
  console.error("This sample runs on a test key only (vp_sk_test_…). It has no sign-in.");
  process.exit(2);
}

// Per-endpoint webhook signing secret (whsec_…), shown ONCE when you create the
// webhook endpoint in the dashboard. This is NOT your API key — verifying with
// the API key will fail against real deliveries.
// Refused when missing or still the .env.example placeholder: verifying against
// an empty or published value would accept a forged delivery.
const webhookSecret = process.env.VON_PAY_WEBHOOK_SECRET?.trim();
if (!webhookSecret || webhookSecret === "whsec_your_endpoint_signing_secret") {
  console.error(
    "VON_PAY_WEBHOOK_SECRET is required (whsec_…). Copy .env.example to .env and fill it in.",
  );
  process.exit(2);
}

const baseUrl =
  process.env.VON_PAY_BASE_URL?.replace(/\/+$/, "") ??
  "https://checkout.vonpay.com";

// Where the issuer's challenge page sends the buyer back. Must be a real,
// reachable URL on YOUR site. Forwarded to the API as `return_url`. Parsed here
// so a bad value stops the server at start, not at a buyer's charge.
const returnUrl = new URL(
  process.env.VON_PAY_RETURN_URL?.replace(/\/+$/, "") ??
    `http://localhost:${port}/3ds/return`,
);

// ⛔ Each order's return link carries that order's own id. The payment provider
// adds only its own `transaction_id` and `transaction_status` to this link, so
// without this the return page cannot tell which order came back. The name is
// unusual so it cannot replace a parameter your own return link already has.
const ORDER_PARAM = "vonpay_sample_order";
function returnUrlFor(orderId: string): string {
  const url = new URL(returnUrl);
  url.searchParams.set(ORDER_PARAM, orderId);
  return url.toString();
}

const vonpay = new VonPayCheckout({ apiKey, baseUrl });

// The saved card to charge (`vp_pmt_test_*` on a test key) and the buyer it
// was saved for. In a real app both come from YOUR records for the signed-in
// customer, never from the request.
const savedPaymentMethodId = process.env.VON_PAY_PAYMENT_METHOD?.trim() || undefined;
const savedCardBuyerId = process.env.VON_PAY_BUYER_ID?.trim() || undefined;

// ─── Reading the 3DS redirect off the intent ──────────────────────────────
//
// On `requires_action`, `intent.nextAction` is a `PaymentIntentNextAction`.
// The API wire shape is `{ type, redirect_to_url: { url } }`, but the SDK
// camelCases every response KEY (except `metadata`) — so read
// `nextAction.redirectToUrl.url`, NOT `redirect_to_url.url` (which is
// `undefined`). The `type` is a string VALUE, not a key, so it stays
// `"redirect_to_url"`. We branch on `type` so a future action type can't
// silently break the redirect.
//
// Redirect from THIS response. If it is ever lost (a timeout, a crash),
// `vonpay.paymentIntents.retrieve(id)` returns the same `nextAction` while the
// payment is still `requires_action`, with an `issuedAt` time — check that
// before sending a buyer, since an old challenge link may no longer work.
function extractRedirectUrl(intent: PaymentIntent): string | null {
  const action = intent.nextAction;
  if (action?.type !== "redirect_to_url") return null;
  const url = action.redirectToUrl?.url;
  if (typeof url !== "string") return null;
  // The URL comes from a trusted source (the API), but we still check it before
  // handing it to res.redirect: never send a buyer's browser to a plain-http,
  // javascript: or data: address, or to one with a user name or password in it,
  // even if a response were ever malformed. The host is the bank's (or its
  // provider's) challenge page, which differs from bank to bank, so it cannot
  // be checked against a fixed list.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
  return parsed.toString();
}

// ─── Express app ────────────────────────────────────────────────────────
// ⛔ Fixed demo amount. A real integration sources this from the cart —
// SERVER-SIDE.
//
// This was read off the request body with a bound:
//
//     typeof body.amount === "number" && Number.isInteger(body.amount) && body.amount > 0
//       ? body.amount : 4999
//
// ⚠ A BOUND IS NOT A PRICE CONTROL, and this one reads as though it were.
// Positive, integer, a number — every value that passes is still a number the
// BUYER chose, so `curl -d '{"amount":1}'` charges one cent for the $49.99 item.
// The check only narrows WHICH wrong price an attacker can pick.
//
// The only correct shape is that the browser cannot influence the amount at all.
// The three sibling samples in this repo already do it this way.
const AMOUNT_MINOR = 4999; // $49.99
const CURRENCY = "USD";

const app = express();

// Security headers on every answer. The pages here run no script, load nothing
// from another site, and must never be shown inside another site's frame: a
// framed Pay button can be clicked by a buyer who cannot see it.
//   form-action 'self' https:  the Pay form posts here, and /charge may answer
//                              with a redirect to the bank's https challenge
//                              page, which browsers check against this list.
//   style-src 'unsafe-inline'  the one inline style on the page at /.
// Referrer-Policy no-referrer: the return link carries the order id and the
// payment provider's transaction id, so no page here passes its address on.
app.use((_req: Request, res: Response, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

// Webhook signature verification is byte-for-byte over the RAW body, so mount
// express.raw() ON THE WEBHOOK ROUTE ONLY, above the generic JSON parser. Every
// other route still gets parsed JSON.
app.use("/webhooks", express.raw({ type: "application/json", limit: "1mb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// ─── Orders ─────────────────────────────────────────────────────────────
// Your order records, in memory for the sample (restarting forgets them, and
// nothing evicts old ones). A real app creates the order row in its database
// and uses that row's id.
//
// ⛔ The idempotency keys below are built from the STORED order's id, never
// from an id made up inside /charge. A double click or a retried POST of the
// same order then sends the SAME key, and the API returns the payment it
// already made instead of charging the card a second time. An id minted per
// request would give every retry a new key, which protects nothing.
interface Order {
  id: string;
  /**
   * The browser that started this order (a random id in an httpOnly cookie).
   * /charge pays the order only for that browser. A real app binds the order
   * to the signed-in buyer instead.
   */
  browserId: string;
  amount: number;
  currency: string;
  /**
   * "open" until a charge comes back, then the payment's own status.
   * "needs_review": a webhook said the payment succeeded, but its amount or
   * currency did not match this order, or it could not be confirmed. A person
   * checks it; nothing here moves it on.
   */
  status: "open" | "needs_review" | PaymentIntent["status"];
  /** The payment made for this order, once the API has answered. */
  intentId?: string;
  /**
   * A capture was sent and its answer was lost or ambiguous. Money may have
   * moved: this order is not captured again until a person has checked it.
   */
  captureUnknown?: boolean;
  /** The capture call now running, so a second path joins it. See captureOrder. */
  capturing?: Promise<CaptureResult>;
}
type CaptureResult = PaymentIntent | "refused" | "retry_later" | "unknown";
const orders = new Map<string, Order>();
// ⚠ At the cap a NEW order is refused (503) until a restart. Nothing is freed:
// an order can hold money, or a capture whose answer was lost, and it has no
// checkout session, so there is no expiry that says nobody can pay it any more.
// The cap protects this process's memory; it is not a rate limit.
const MAX_ORDERS = 10_000;
const hasRoomForOrder = (): boolean => orders.size < MAX_ORDERS;

function createOrder(browserId: string): Order {
  const order: Order = {
    id: `ord_${randomUUID()}`,
    browserId,
    amount: AMOUNT_MINOR,
    currency: CURRENCY,
    status: "open",
  };
  orders.set(order.id, order);
  return order;
}

// ─── Which browser is this ──────────────────────────────────────────────
// ⚠ UNAUTHENTICATED DEMO. This sample has no sign-in, so the closest it can
// come to "this buyer's order" is "the browser that started this order". The
// id in the cookie is random and lives only on this server, so a caller who
// learns an order id (it is in the bank's return link) cannot pay that order
// from another browser. It does NOT stop a caller from starting their own
// order and charging the saved card in VON_PAY_PAYMENT_METHOD: anyone who can
// reach this server can do that. Run it only on a test key, on your machine.
const BROWSER_COOKIE = "pi3ds_browser";

function readBrowserId(req: Request): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== BROWSER_COOKIE) continue;
    const value = rest.join("=");
    return /^[0-9a-f-]{36}$/.test(value) ? value : undefined;
  }
  return undefined;
}

// The browser's id, minting one (and setting its cookie) on first use.
function browserIdFor(req: Request, res: Response): string {
  const existing = readBrowserId(req);
  if (existing !== undefined) return existing;
  const id = randomUUID();
  // httpOnly: page scripts cannot read it. sameSite "lax": a cross-site POST
  // to /charge does not carry it. secure: when this request came over HTTPS.
  res.cookie(BROWSER_COOKIE, id, { httpOnly: true, sameSite: "lax", secure: req.secure, path: "/" });
  return id;
}

// Money is held or taken. A repeat /charge must not read like a new payment.
// ⛔ `captured` is NOT here: it means the capture was sent and the processor
// has not confirmed it. It can still fail. Only `succeeded` means money taken.
function orderHoldsMoney(order: Order): boolean {
  return order.status === "authorized" || order.status === "succeeded";
}

// The statuses with a known result. Every other status a payment can have
// (`captured` and `processing` today, and any status added later) means the
// result is not known yet: never fulfil, charge again or retry on it. Wait for
// the webhook, which moves the order on (moveOrder). `needs_review` waits for a
// person.
const KNOWN_ORDER_STATUSES: readonly string[] = [
  "open",
  "requires_action",
  "authorized",
  "succeeded",
  "failed",
  "voided",
  "cancelled",
];

// A payment was made for this order and its result is not known yet.
function orderAwaitsResult(order: Order): boolean {
  return !KNOWN_ORDER_STATUSES.includes(order.status);
}

// Only an order still holding money captures, and never after an unknown capture.
// A function, not an inline test: the answer can change during an await, because a
// webhook and a buyer's return run at the same time.
function mayCapture(order: Order): boolean {
  return order.status === "authorized" && order.captureUnknown !== true;
}

// Webhooks can arrive late and out of order, and a read can race a webhook, so
// an order only moves forward:
//   succeeded     money taken. Final here (refunds and disputes are other events).
//   needs_review  a person is checking it. Nothing here moves it.
//   captured      the capture is pending at the processor. It ends in
//                 `succeeded`, or in `failed` if the processor declines it.
//   authorized    money held. A capture, or a released hold, moves it on. A
//                 late failure does not: the hold is still there. A released
//                 hold must move it, or the order would refuse every new /charge.
// Every other status takes the payment's new status.
function moveOrder(order: Order, status: PaymentIntent["status"]): void {
  switch (order.status) {
    case "succeeded":
    case "needs_review":
      return;
    case "captured":
      if (status === "succeeded" || status === "failed") order.status = status;
      return;
    case "authorized":
      if (status === "succeeded" || status === "captured" || status === "voided" || status === "cancelled") {
        order.status = status;
      }
      return;
    default:
      order.status = status;
  }
}

// The order this payment was made for, if this server made it.
function orderForIntent(intentId: string | null): Order | undefined {
  if (intentId === null) return undefined;
  for (const order of orders.values()) {
    if (order.intentId === intentId) return order;
  }
  return undefined;
}

// A payment's amount and currency are this order's own.
function matchesOrder(order: Order, amount: number | null, currency: string | null): boolean {
  return amount === order.amount && currency !== null && currency.toUpperCase() === order.currency;
}

// Hand the order to a person. A real app alerts its staff here.
// ⛔ A paid order stays paid: a check that runs after another path already
// confirmed the payment (a read that finishes late, say) logs, and changes nothing.
function markForReview(order: Order, reason: string): void {
  if (order.status === "succeeded") {
    console.warn({ msg: "order_paid_review_skipped", orderId: order.id, intentId: order.intentId, reason });
    return;
  }
  order.status = "needs_review";
  console.error({ msg: "order_needs_review", orderId: order.id, intentId: order.intentId, reason });
}

// The one capture call. Every path uses it, so the key is always {order}:capture
// and a repeat from any path collapses into one capture.
//
// The webhook and the buyer's return can arrive together. The second one joins the
// call already running: two calls at once can get a "still running" answer, which
// would read as an unknown capture. This map is per process, so a real app with
// more than one process takes this claim with an atomic update on the order row.
function captureOrder(order: Order, intentId: string): Promise<CaptureResult> {
  order.capturing ??= sendCapture(order, intentId).finally(() => {
    order.capturing = undefined;
  });
  return order.capturing;
}

// ⛔ Three different failures. The order is kept in all of them, at `authorized`:
//   refused      The API answered no. No money moved, and repeating cannot help.
//   retry_later  The API answered no for now. No money moved. Repeat the same key.
//   unknown      A 5xx, a lost answer, or "reconcile". The capture may have gone
//                through, and an idempotency key does not make a repeat safe here.
//                Do NOT capture again: read the payment or ask a person first.
async function sendCapture(order: Order, intentId: string): Promise<CaptureResult> {
  try {
    const captured = await vonpay.paymentIntents.capture(intentId, undefined, {
      idempotencyKey: `${order.id}:capture`,
    });
    // Through moveOrder: a webhook may have moved the order on during the call.
    moveOrder(order, captured.status);
    return captured;
  } catch (err) {
    logVonPayError("capture", err);
    if (err instanceof VonPayError && err.status < 500 && err.nextAction !== "reconcile") {
      return err.retryable ? "retry_later" : "refused";
    }
    order.captureUnknown = true;
    return "unknown";
  }
}

// POST /orders — start an order. Returns its id; pass it to /charge.
app.post("/orders", (req: Request, res: Response): void => {
  if (!hasRoomForOrder()) {
    res.status(503).json({ error: "Too many open orders. Please try again later." });
    return;
  }
  res.status(201).json({ orderId: createOrder(browserIdFor(req, res)).id });
});

// ─── Create + 3DS branch ─────────────────────────────────────────────────
// POST /charge  { orderId } — the server decides what is charged, and to which
// card. The order id only says WHICH of your orders this is.
//
// ⛔ The card is NOT read from the request. This route used to accept
// `{ paymentMethod: "vp_pmt_..." }` in the body, which let anyone who had seen
// another buyer's saved-card id (a support paste, a log, their own devtools)
// charge that card through your server. Card ids are not secrets. Look the card
// up server-side for the signed-in customer, exactly as the amount below is
// fixed server-side, and send `buyerId` so the API refuses a card saved for
// someone else.
//
// We use capture_method: "manual" so a 3DS success lands on `authorized`
// (auth held, not captured) and we capture explicitly. With
// capture_method: "automatic" the same flow collapses straight to `succeeded`.
//
// ⚠ Before deploying, rate-limit /orders and /charge (per buyer and per IP) and
// put your bot / card-testing protection in front of them. /charge moves money
// with your secret key on every call, which is exactly what card testers look
// for. This sample deliberately has neither.
app.post("/charge", async (req: Request, res: Response): Promise<void> => {
  // There is no made-up test token: in test mode a `vp_pmt_test_*` token is a
  // real card saved on your sandbox account's payment provider test
  // environment, and whether the bank challenges is up to that environment —
  // use a card your provider's test environment challenges.
  const paymentMethodId = savedPaymentMethodId;
  const buyerId = savedCardBuyerId;
  if (!paymentMethodId || !buyerId) {
    res.status(400).json({
      error: "No saved card to charge. Set VON_PAY_PAYMENT_METHOD and VON_PAY_BUYER_ID.",
    });
    return;
  }

  // The order must be one THIS server created. Its stored amount and id are
  // what get charged and keyed; nothing else in the request is read.
  // It must also be paid from the browser that started it (see BROWSER_COOKIE).
  // An unknown order and another browser's order get the same answer, so the
  // reply does not confirm that an order id exists.
  const requested: unknown = req.body?.orderId;
  const found = typeof requested === "string" ? orders.get(requested) : undefined;
  const order = found !== undefined && found.browserId === readBrowserId(req) ? found : undefined;
  if (!order) {
    res.status(400).json({
      error: "Unknown order. Start one with POST /orders (or load the page at /), then pay it.",
    });
    return;
  }
  const orderId = order.id;

  // ⛔ An order that holds or took money, or whose payment has no result yet,
  // answers a conflict, so a repeat cannot read like a new payment. The
  // idempotency key alone would replay the old answer in silence. A payment
  // still at the bank's check (requires_action) or declined is not refused
  // here: its replay is the same redirect or decline.
  if (orderHoldsMoney(order) || orderAwaitsResult(order)) {
    res.status(409).json({
      error: "This order already has a payment. Do not pay again.",
      code: "order_already_charged",
      orderStatus: order.status,
      intentId: order.intentId,
    });
    return;
  }

  const chargeParams: CreatePaymentIntentParams = {
    amount: order.amount,
    currency: order.currency,
    captureMethod: "manual",
    paymentMethod: { id: paymentMethodId },
    // ⛔ Send the buyer the card was saved for on every saved-card charge. The
    // API returns 404 payment_method_not_found when it does not match, which is
    // what stops a stored card being billed to the wrong customer. It only
    // protects you when you send it (see the saved-cards-mit sample), so this
    // route charges nothing without it.
    buyerId,
    returnUrl: returnUrlFor(orderId),
    metadata: { order_id: orderId, sample: "payment-intents-3ds" },
  };

  let intent: PaymentIntent;
  try {
    // Same order → same key → the API answers a repeat with the payment it
    // already made. ⚠ It replays a decline too: to let the buyer try again
    // after a decline, start a new order (or add an attempt number to the key).
    intent = await vonpay.paymentIntents.create(chargeParams, {
      idempotencyKey: `${orderId}:authorize`,
    });
  } catch (err) {
    logVonPayError("charge.create", err);
    res.status(502).json({ error: "Could not create payment intent" });
    return;
  }

  // Through moveOrder: a repeat of this order replays the FIRST answer, and a
  // webhook may have moved the order on since.
  moveOrder(order, intent.status);
  order.intentId = intent.id;

  switch (intent.status) {
    case "requires_action": {
      // 3DS / SCA: the bank wants to challenge the buyer. Redirect at the TOP
      // LEVEL of the browser — never inside an iframe (banks frame-bust).
      const url = extractRedirectUrl(intent);
      if (!url) {
        // requires_action with no usable redirect we recognize. Fail safe.
        console.error({
          route: "/charge",
          msg: "requires_action_without_known_redirect",
          intentId: intent.id,
        });
        res
          .status(502)
          .json({ error: "Authentication required but no supported next_action" });
        return;
      }
      console.log({
        route: "/charge",
        msg: "redirecting_to_3ds_challenge",
        intentId: intent.id,
        orderId,
      });
      // 303 so the browser does a GET to the challenge page.
      res.redirect(303, url);
      return;
    }

    case "authorized": {
      // No challenge required. Funds are held — capture to settle.
      const captured = await captureOrder(order, intent.id);
      if (typeof captured === "string") {
        // The order stays `authorized`: the money is held, so another /charge
        // answers 409. Finish the capture, or void the hold, from your own
        // back office.
        res.status(502).json({ error: "Authorized but capture failed" });
        return;
      }
      if (captured.status !== "succeeded") {
        // ⛔ `captured` is NOT money taken: the capture was sent and the
        // processor has not confirmed it, and it can still fail. Wait for the
        // webhook (payment_intent.succeeded or .failed). A repeat answers 409.
        res.status(202).json({ outcome: "pending", intentId: captured.id, status: captured.status });
        return;
      }
      res.json({
        outcome: "succeeded",
        intentId: captured.id,
        status: captured.status,
        amount: captured.amount,
        currency: captured.currency,
      });
      return;
    }

    case "succeeded": {
      // Unexpected for a manual-capture create, but money was taken. A repeat
      // of this order now answers 409.
      res.json({
        outcome: "succeeded",
        intentId: intent.id,
        status: intent.status,
      });
      return;
    }

    case "voided":
    case "cancelled":
    case "failed": {
      // Declined before any challenge.
      //
      // ⛔ `declineCode` IS NOT UNCONDITIONALLY BROWSER-SAFE, and this sample
      // used to relay it raw. When it is `blocked_by_rule` it means one of YOUR
      // OWN rules refused the charge, not the cardholder's bank — and anyone
      // holding your publishable key could then iterate cards and map which
      // brands, ranges or countries your rules refuse, in order to route around
      // them. The buyer's next step is identical either way: a different card.
      //
      // So substitute the generic value for that one case. Everything else is
      // safe to pass through, and `declineMessage` (SDK 2.1.0+) gives you
      // buyer-ready copy under the same rule.
      const browserSafeDeclineCode =
        intent.declineCode === "blocked_by_rule" ? "card_declined" : intent.declineCode;

      res.status(402).json({
        outcome: "failed",
        intentId: intent.id,
        declineCode: browserSafeDeclineCode,
      });
      return;
    }

    default: {
      // Never fulfil, charge again or retry on a status you do not recognise.
      // Wait for the webhook. Two cases today: `processing` (the card processor
      // is still deciding, so it is not failed) and `captured` (a capture the
      // processor has not confirmed yet). A repeat of this order answers 409
      // until the webhook moves it on.
      res.status(202).json({
        outcome: "pending",
        intentId: intent.id,
        status: intent.status,
      });
    }
  }
});

// ─── 3DS return landing ───────────────────────────────────────────────────
// The issuer sends the buyer back here after the challenge. The link says only
// WHICH order came back, and anyone can open or reload it, so nothing else in the
// request is read and the payment's status comes from the API, on your key.
//
// A payment the API reports as held is captured here too, because the
// payment_intent.authorized webhook may not reach you (for example, when your
// subscription did not select it; see the README). Both paths
// use the order's {order}:capture key, so together they make one capture, and
// reloading this page makes none.
//
// ⛔ Only the browser that started the order captures, exactly as only it can
// pay (see BROWSER_COOKIE). The order id is in this link, and the link can be
// seen by others (a shared screen, a forwarded address, a log). Any other
// browser only refreshes the order's status from the API; the webhook
// captures. The bank sends the buyer back with a top-level GET, which carries
// the sameSite "lax" cookie.
//
// ⛔ Do not fulfill from this handler. Fulfill on payment_intent.succeeded.
// ⚠ A buyer who never comes back does not reach this code. Without the webhook,
// that payment stays held until you find it some other way.
app.get("/3ds/return", async (req: Request, res: Response): Promise<void> => {
  const requested = req.query[ORDER_PARAM];
  const order = typeof requested === "string" ? orders.get(requested) : undefined;
  if (order?.intentId) {
    const sameBrowser = order.browserId === readBrowserId(req);
    await refreshOnReturn(order, order.intentId, sameBrowser);
  }
  res.type("html").send(
    [
      "<h1>Authentication complete</h1>",
      "<p>Your bank has finished the security check. We're confirming the",
      "payment now — your order updates as soon as we receive the result.</p>",
      `<p>Reference: ${escapeHtml(order?.id ?? "(none)")}</p>`,
      "<p><em>This page never fulfills. The real outcome is verified server-side",
      "from the payment_intent.succeeded / payment_intent.failed webhook.</em></p>",
    ].join("\n"),
  );
});

// The buyer sees the same page whatever happens here. A failed read or capture is
// left for the webhook, or for a person, as the capture table in the README says.
async function refreshOnReturn(order: Order, intentId: string, mayStartCapture: boolean): Promise<void> {
  if (
    order.status === "succeeded" ||
    order.status === "captured" ||
    order.status === "needs_review" ||
    order.captureUnknown === true
  ) {
    return;
  }

  let status: PaymentIntent["status"];
  try {
    ({ status } = await vonpay.paymentIntents.retrieve(intentId));
  } catch (err) {
    logVonPayError("return.retrieve", err);
    return;
  }
  moveOrder(order, status);

  // Capture only what the API says is held NOW, and only for the browser that
  // started the order. A webhook may have captured or marked the order during
  // the read, and staff may have voided the hold.
  if (!mayStartCapture || status !== "authorized" || !mayCapture(order)) return;
  await captureOrder(order, intentId);
}

// ─── Webhook receiver — confirms the post-3DS terminal state ──────────────
// Header:  x-vonpay-signature: t=<unix>,v1=<hex>  (timestamp is INSIDE the
//          header; there is no separate timestamp header)
// Secret:  the per-endpoint whsec_* signing secret (NOT your API key)
//
// `constructEvent` verifies the signature + replay window and throws on any
// failure (the verification gate this sample relies on). It returns the SDK's
// typed `WebhookEvent` union, which includes the `payment_intent.*` family:
// discriminator `type`, body nested under `data`, decline reason at
// `data.failure_reason`. Switching on `event.type` narrows `event.data`.
//
// ⛔ Answer fast. A delivery that gets no answer within 10 seconds counts as
// failed and is sent again. So the handler records what the event says, answers
// 200, and does anything that calls the API (a capture, a read) after the
// answer has gone. A real app puts that work on a job queue.

// Webhook event ids (`vp_evt_*`) already handled. A redelivery (after a timeout,
// a 5xx, or a manual resend) carries the same id and is acknowledged with no
// second action. Recorded only AFTER the handler ran, so a failed attempt is
// handled again. A real app keeps these in a table with a UNIQUE event id; this
// Set keeps the newest HANDLED_EVENT_CAP ids, so a flood of signed deliveries
// cannot grow it without limit. ⚠️ A forgotten id reads as new again.
const handledEventIds = new Set<string>();
const HANDLED_EVENT_CAP = 10_000;

function markEventHandled(eventId: string): void {
  if (handledEventIds.has(eventId)) return;
  if (handledEventIds.size >= HANDLED_EVENT_CAP) {
    const oldest = handledEventIds.values().next().value;
    if (oldest !== undefined) handledEventIds.delete(oldest);
  }
  handledEventIds.add(eventId);
}

// How the capture after payment_intent.authorized retries an answer that says
// "not yet" (the same key each time, so the tries make one capture).
const CAPTURE_TRIES = 3;
const CAPTURE_RETRY_MS = 5_000;

// Capture a held payment after the webhook has been answered.
async function captureAfterHold(order: Order, intentId: string): Promise<void> {
  let result: CaptureResult | "not_needed" = "not_needed";
  for (let attempt = 1; attempt <= CAPTURE_TRIES; attempt++) {
    // A late event or the buyer's return may have captured it meanwhile.
    if (!mayCapture(order)) {
      result = "not_needed";
      break;
    }
    result = await captureOrder(order, intentId);
    if (result !== "retry_later" || attempt === CAPTURE_TRIES) break;
    await new Promise((resolve) => setTimeout(resolve, CAPTURE_RETRY_MS));
  }
  // "refused", "unknown" and a "retry_later" that never cleared leave the order
  // at `authorized` for a person to check (the capture table in the README).
  // A real app alerts its staff on them: they are logged as errors here, so an
  // alert can key on them. ⛔ The webhook's event id is already marked handled
  // (it was answered before this ran), so a redelivery does NOT retry this
  // capture: a person, or your job queue's own retry, must.
  const outcome = typeof result === "string" ? result : result.status;
  const settled = outcome === "not_needed" || outcome === "captured" || outcome === "succeeded";
  (settled ? console.log : console.error)({ route: "/webhooks", msg: "capture_job_done", orderId: order.id, outcome });
}

// payment_intent.succeeded with no amount or currency: read the payment, and
// mark the order paid only when the API says it succeeded for this order's
// amount and currency.
async function confirmSucceeded(order: Order, intentId: string): Promise<void> {
  try {
    const read = await vonpay.paymentIntents.retrieve(intentId);
    if (read.status === "succeeded" && matchesOrder(order, read.amount, read.currency)) {
      moveOrder(order, "succeeded");
      console.log({ route: "/webhooks", msg: "fulfill_order", orderId: order.id });
    } else {
      markForReview(order, `read_status_${read.status}_or_amount_mismatch`);
    }
  } catch (err) {
    logVonPayError("webhook.retrieve", err);
    markForReview(order, "read_failed");
  }
}

app.post("/webhooks", (req: Request, res: Response): void => {
  const signature = req.headers["x-vonpay-signature"];
  if (typeof signature !== "string") {
    res.status(400).json({ error: "Missing x-vonpay-signature header" });
    return;
  }

  let event: WebhookEvent;
  try {
    // Verify signature + replay window (throws on failure).
    event = vonpay.webhooks.constructEvent(req.body as Buffer, signature, webhookSecret);
  } catch (err) {
    // 400 (not 200) so the delivery engine retries. Log only err.message — the
    // full error object can carry signature/HMAC bytes in its diagnostic
    // fields, which must never reach stdout.
    console.warn({
      route: "/webhooks",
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

  // Dedupe on `event.id` (`vp_evt_*`), unique per outbound event. Answer 200,
  // not 4xx: the delivery was accepted, it was simply handled already.
  if (handledEventIds.has(event.id)) {
    res.status(200).json({ received: true, deduped: true });
    return;
  }

  // Work that calls the API, started after the 200 below has been sent.
  let afterAnswer: (() => Promise<void>) | undefined;

  switch (event.type) {
    case "payment_intent.succeeded": {
      // ⛔ A LATE payment that Von Payments already refunded in full: it
      // arrived after its checkout was closed as not paid, and the buyer got
      // the money back. Do NOT fulfil on it, and leave the order as it is.
      if (event.data.late_payment_auto_refunded === true) {
        console.log({
          route: "/webhooks",
          type: event.type,
          eventId: event.id,
          msg: "late_payment_auto_refunded_not_fulfilled",
        });
        break;
      }
      // 3DS passed (or no challenge was needed) and funds settled. THIS is the
      // signal to fulfill — not the /3ds/return page — and only for the amount
      // and currency of the order this payment was made for.
      const intentId = event.data.payment_intent_id;
      const order = orderForIntent(intentId);
      if (!order || intentId === null || order.status === "succeeded" || order.status === "needs_review") {
        console.log({ route: "/webhooks", type: event.type, eventId: event.id, orderFound: order !== undefined });
        break;
      }
      const { amount, currency } = event.data;
      if (amount === null || currency === null) {
        // The event does not say what was paid: read the payment first.
        afterAnswer = () => confirmSucceeded(order, intentId);
      } else if (matchesOrder(order, amount, currency)) {
        moveOrder(order, "succeeded");
        console.log({
          route: "/webhooks",
          type: event.type,
          eventId: event.id,
          transactionId: event.data.transaction_id,
          orderId: order.id,
          msg: "fulfill_order",
        });
      } else {
        // Paid, but not this order's amount or currency. Do not fulfil.
        markForReview(order, "amount_or_currency_mismatch");
      }
      break;
    }
    case "payment_intent.authorized": {
      // 3DS passed on a manual-capture payment. The money is held, not taken,
      // and an unused hold lapses at the bank, so capture it. The return page
      // captures too, but the buyer's browser may never come back.
      const intentId = event.data.payment_intent_id;
      const order = orderForIntent(intentId);
      if (order) moveOrder(order, "authorized");
      console.log({
        route: "/webhooks",
        type: event.type,
        eventId: event.id,
        orderFound: order !== undefined,
        msg: "funds_held",
      });
      // A redelivery or a late event finds the order already captured, or with
      // a capture nobody may repeat.
      if (!order || intentId === null || !mayCapture(order)) break;
      afterAnswer = () => captureAfterHold(order, intentId);
      break;
    }
    case "payment_intent.failed": {
      // 3DS challenge rejected, the charge declined, or a pending capture
      // declined by the processor. Do NOT fulfill.
      const order = orderForIntent(event.data.payment_intent_id);
      if (order) moveOrder(order, "failed");
      console.log({
        route: "/webhooks",
        type: event.type,
        eventId: event.id,
        transactionId: event.data.transaction_id,
        failureReason: event.data.failure_reason,
        msg: "do_not_fulfill",
      });
      break;
    }
    default:
      // Forward-compatible: ack unknown events so they aren't redelivered. New
      // event types can ship without an SDK bump — never 5xx one you don't know.
      // This includes charge.* / refund.* (handled in other samples) and
      // payment_intent.cancelled.
      console.log({
        route: "/webhooks",
        msg: "event_ignored",
        type: event.type,
      });
  }

  // ⛔ Marked handled here, BEFORE the after-answer work runs. That is the price
  // of answering fast: the 200 below tells Von Payments not to send this event
  // again, so a redelivery could not retry a failed capture anyway. The capture
  // job logs every outcome that needs a person (see captureAfterHold); in a
  // real app that work goes on a job queue with its own retries.
  markEventHandled(event.id);
  res.status(200).json({ received: true });
  if (afterAnswer) {
    afterAnswer().catch((err: unknown) => logVonPayError("webhook.after_answer", err));
  }
});

// ─── Health + index ───────────────────────────────────────────────────────
app.get("/health", async (_req, res) => {
  try {
    const health = await vonpay.health();
    res.json(health);
  } catch (err) {
    console.error(
      "Health check failed:",
      err instanceof Error ? err.message : String(err),
    );
    res.status(503).json({ status: "unreachable" });
  }
});

app.get("/", (req, res) => {
  // One order per page view. Submitting this form twice sends the same order
  // id, so it can only ever be charged once: the second submit gets the same
  // decline or bank redirect, or a 409 once the order holds money.
  if (!hasRoomForOrder()) {
    res.status(503).type("text").send("Too many open orders. Please try again later.");
    return;
  }
  const order = createOrder(browserIdFor(req, res));
  res.type("html").send(
    [
      "<h1>Von Payments — Payment Intents 3DS sample</h1>",
      '<p style="background:#fee;border:1px solid #c00;padding:8px">',
      "<strong>Unauthenticated demo. Test keys only, on your own machine.</strong>",
      "There is no sign-in: anyone who can reach this server can charge the saved",
      "card in VON_PAY_PAYMENT_METHOD. A real app charges the signed-in buyer's own",
      "card, looked up on the server.</p>",
      "<p>Orders are kept in memory and never removed: at 10,000 a new one is refused until a restart.</p>",
      "<p>Click pay to create a manual-capture intent with the saved card in",
      "VON_PAY_PAYMENT_METHOD. If the bank challenges, the server redirects",
      "you to the issuer challenge, then confirms the outcome from the webhook.</p>",
      '<form action="/charge" method="POST">',
      `  <input type="hidden" name="orderId" value="${escapeHtml(order.id)}" />`,
      "  <button type=\"submit\">Pay $49.99 (3DS challenge)</button>",
      "</form>",
      "<p>POST /orders — start an order</p>",
      "<p>POST /charge — create intent for an order, redirect to 3DS on requires_action</p>",
      "<p>GET  /3ds/return — issuer challenge return (in the browser that started the order, captures a held payment; never fulfills)</p>",
      "<p>POST /webhooks — verifies x-vonpay-signature, answers at once, confirms terminal state</p>",
    ].join("\n"),
  );
});

// This machine only: there is no sign-in here.
app.listen(port, "127.0.0.1", () => {
  console.warn(
    "⚠ Unauthenticated demo: anyone who can reach this server can charge the saved card in VON_PAY_PAYMENT_METHOD. Test keys only, on your own machine.",
  );
  console.log({
    msg: "server_started",
    url: `http://localhost:${port}`,
    baseUrl,
    returnUrl: returnUrl.toString(),
  });
});

// ─── Helpers ────────────────────────────────────────────────────────────
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function logVonPayError(label: string, err: unknown): void {
  if (err instanceof VonPayError) {
    // VonPayError carries machine-readable code + status + requestId, plus
    // lifecycle extras (currentStatus / rejectReason) on 422 invalid_transition.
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
  console.error(`[${label}]`, err instanceof Error ? err.message : String(err));
}
