/**
 * The embedded-checkout sample's routes, built around the one thing that
 * differs between running it and testing it: the SDK client. `server.ts`
 * supplies the real one and listens; a test can supply a stubbed client and
 * drive these exact handlers over HTTP.
 *
 * See server.ts for what each route does and which env vars it reads.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type Request, type Response } from "express";
import {
  VonPayError,
  type PaymentIntentStatus,
  type VonPayCheckout,
} from "@vonpay/checkout-node";

// Re-exported so a test builds its errors from the SAME module this file
// checks with `instanceof`.
export { VonPayError };

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The amount the demo charges. Real integrations derive this from the cart,
// on the server: the browser never sends an amount.
const AMOUNT = 4999; // $49.99 in the currency's minor unit
const CURRENCY = "USD";

/** The parts of the SDK client these routes use. */
export type CheckoutClient = Pick<VonPayCheckout, "paymentIntents" | "sessions">;

export interface AppDeps {
  client: CheckoutClient;
  /** vp_pk_* — sent to the browser. */
  publishableKey: string;
  /** Optional API base override, passed to the browser SDK too. */
  apiBase?: string;
  /**
   * Express's `trust proxy` setting. Leave it off (the default) when browsers
   * reach this server directly. Behind a TLS-terminating proxy or load
   * balancer, set it to that hop (e.g. `1`), so `req.secure` reflects the
   * buyer's HTTPS connection and the checkout cookie is marked `Secure`.
   * Never trust a proxy you do not run: `X-Forwarded-Proto` is then the
   * caller's word.
   */
  trustProxy?: boolean | number | string;
  /** Most checkouts kept in memory; at the cap a new one is refused (503). Default 10,000. */
  maxCheckouts?: number;
  /**
   * The page's full Content-Security-Policy, built at start from vora.js's
   * published list for the pinned version (see vora-csp.ts). Without it the
   * server still forbids framing (`frame-ancestors 'none'`), and nothing else.
   */
  contentSecurityPolicy?: string;
  /**
   * Turns on `POST /api/capture` (manual-capture holds). The caller must send
   * `Authorization: Bearer <shopToken>`: it is YOUR shop's order system, never
   * the buyer's browser. Unset (the default): the route is off (404).
   */
  shopToken?: string;
}

// ───────────────────────────────────────────────────────────────────────
// The checkout record. A real integration keeps this on its order row; the
// sample keeps it in memory, keyed by a random id in an httpOnly cookie, so
// the browser can name ITS checkout but cannot point the server at anyone
// else's session or payment. (In memory: restarting the server forgets it.
// A dev stub, not something to deploy.)
// ───────────────────────────────────────────────────────────────────────

interface CheckoutRecord {
  sessionId: string;
  /**
   * YOUR customer reference, sent as `buyerId` on the session and on the
   * charge. The card the browser saves on this session is saved for this
   * customer, and the API refuses that card on a charge that names anyone else.
   */
  buyerId: string;
  /** When the session stops working. Absent means unknown. */
  expiresAt?: string;
  /** The payment intent this server created, once it has charged. */
  intentId?: string;
  /** The last charge was a confirmed decline, so no money moved. */
  lastChargeFailed?: boolean;
  /** A charge request is running right now (set before the API call). */
  charging?: boolean;
  /**
   * A charge was sent and its answer was lost or ambiguous, so no intent id
   * was recorded. Money may have moved: no further charge on this checkout.
   */
  chargeUnresolved?: boolean;
  /** `POST /api/create-session` is deciding whether to replace this checkout. */
  replacing?: boolean;
}

const COOKIE = "embedded_checkout";

// How long after its session expired an unpaid checkout is kept. A payment can
// still complete after the session's time limit: the API keeps a payment that
// is waiting on the bank open for up to 24 hours past it, and not every late
// payment is refunded automatically. Its webhook is then retried for about 79
// hours. So about 103 hours, rounded up to five days.
const FREE_AFTER_EXPIRY_MS = 5 * 24 * 60 * 60 * 1000;

type Outcome =
  | "paid" // money captured
  | "held" // authorised, not captured: capture or void it; do not fulfil yet
  | "pending" // started, result not final: wait for the webhook
  | "requires_action" // the bank wants a 3-D Secure check
  | "failed"; // declined, voided or cancelled: nothing to fulfil

function outcomeForIntent(status: PaymentIntentStatus): Outcome {
  switch (status) {
    case "succeeded":
      return "paid";
    case "authorized":
      return "held";
    case "captured":
      // A capture still pending at the processor: not money in hand yet.
      return "pending";
    case "requires_action":
      return "requires_action";
    case "failed":
    case "voided":
    // The bank's security check was cancelled by staff (in your dashboard's
    // virtual terminal). No money moved.
    case "cancelled":
      return "failed";
  }
  // Never fulfil, charge again or retry on a status you do not recognise.
  // Wait for the webhook. `processing` is the case today: the card processor
  // is still deciding, so it is not failed.
  return "pending";
}

/**
 * True only when nothing can be lost by replacing this checkout: its session
 * has expired (more than `marginMs` ago), and no charge on it succeeded, is
 * running, or has a lost answer.
 */
function canStartOver(checkout: CheckoutRecord, marginMs = 0): boolean {
  const expiresAt = Date.parse(checkout.expiresAt ?? "");
  if (Number.isNaN(expiresAt) || expiresAt + marginMs > Date.now()) return false;
  if (checkout.charging === true || checkout.chargeUnresolved === true) return false;
  return checkout.intentId === undefined || checkout.lastChargeFailed === true;
}

/**
 * The card form can charge at submit (a charge-and-save session) without this
 * server ever seeing an intent id, so `canStartOver` alone cannot know the
 * buyer already paid. Before replacing an expired checkout, read its session
 * with the secret key and start over only when the API says no payment can be
 * on it: nothing was paid or held, and it expired with no payment started
 * (`pending`), after a declined last attempt (`failed`), or after staff
 * cancelled a bank check (`authentication_cancelled`). `processing` means a
 * payment was started and its outcome never reported: not "nothing was
 * charged". A failed read keeps the old checkout: the buyer is not offered a
 * second payment on a guess. (The API's `paymentRecorded` flag, which can lead
 * `paymentStatus`, comes only on a conflict reply, not on this read, so the
 * guard also requires that the session names no payment intent at all.)
 */
async function sessionHoldsNoPayment(client: CheckoutClient, sessionId: string): Promise<boolean> {
  try {
    const session = await client.sessions.get(sessionId);
    return (
      session.status === "expired" &&
      session.paymentStatus === "unpaid" &&
      // Explicitly null: no payment intent was ever created on the session.
      // Absent means a server that does not send the field: unknown, not "none".
      session.paymentIntentId === null &&
      (session.expiredFrom === "pending" ||
        session.expiredFrom === "failed" ||
        session.expiredFrom === "authentication_cancelled")
    );
  } catch (err) {
    logUpstreamError("session read before starting over", err);
    return false;
  }
}

export function createApp({
  client,
  publishableKey,
  apiBase,
  trustProxy = false,
  maxCheckouts = 10_000,
  contentSecurityPolicy = "frame-ancestors 'none'",
  shopToken,
}: AppDeps): Express {
  const app = express();
  app.set("trust proxy", trustProxy);
  // The script policy (built from vora.js's published list), which also
  // forbids framing: a framed Pay button can be clicked by a buyer who cannot
  // see it.
  app.use((_req, res, next) => {
    res.setHeader("Content-Security-Policy", contentSecurityPolicy);
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    // The browser uses each file as the type the server names, never a guess.
    res.setHeader("X-Content-Type-Options", "nosniff");
    // No camera, microphone or location for this page or its frames. Payment
    // stays allowed: Apple Pay and Google Pay need it.
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });
  app.use(express.json({ limit: "8kb" }));

  const checkouts = new Map<string, CheckoutRecord>();
  // ⚠ In memory, so a flood of new checkouts grows this map. At the cap, old
  // checkouts that never took money are freed first (see canStartOver), then a
  // NEW checkout is refused (503). ⛔ One that was paid, is being charged, or
  // has a charge whose answer was lost is never dropped: dropping it would drop
  // the lock that stops a second charge. The cap protects this process's
  // memory; it is not a rate limit.
  let lastLook = 0;
  // ⚠ Limit: freeing at the cap reads no session. A checkout the card form
  // charged at submit (this server holds no intent id for it) is freed 5 days
  // after its session expired, past the time a late payment can still land. A
  // real shop keeps the order row instead, and never frees a paid order.
  function hasRoomForCheckout(): boolean {
    // At most one look a second: while the store is full of recent orders, a look frees nothing.
    if (checkouts.size >= maxCheckouts && Date.now() - lastLook >= 1_000) {
      lastLook = Date.now();
      for (const [id, c] of checkouts) if (canStartOver(c, FREE_AFTER_EXPIRY_MS)) checkouts.delete(id);
    }
    return checkouts.size < maxCheckouts;
  }

  function readCheckout(req: Request): CheckoutRecord | undefined {
    const header = req.headers.cookie ?? "";
    for (const part of header.split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name !== COOKIE) continue;
      // A malformed cookie (a stray `%`) names no checkout: treat it as none
      // rather than failing the request.
      try {
        return checkouts.get(decodeURIComponent(rest.join("=")));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  // Expose the publishable key + amount to the browser. The publishable key
  // is safe to ship to the client: it can only authenticate VORA's public
  // endpoints, never move money on its own.
  app.get("/api/config", (_req: Request, res: Response) => {
    res.json({
      publishableKey,
      apiBase: apiBase ?? null,
      amount: AMOUNT,
      currency: CURRENCY,
    });
  });

  /**
   * Create a checkout session. The browser calls this, gets back the
   * session id, then loads the card field against it with the publishable
   * key. The session carries the amount/currency the embed will charge.
   *
   * ⛔ ONE CHECKOUT PER BROWSER. A second tab or a reload sends the cookie and
   * gets the SAME session back, so the one-charge lock in /api/charge covers it.
   * This applies after a payment too: the server cannot tell whether the browser
   * saw the answer, and a new checkout here would let the buyer pay twice. A
   * browser with no cookie still gets a new checkout, because this demo has no
   * order to tie it to. A real shop keys the session on its own order id.
   */
  app.post("/api/create-session", async (req: Request, res: Response) => {
    const open = readCheckout(req);
    if (open !== undefined) {
      // Two tabs or a double click must not both replace the same checkout:
      // the one that loses the race would hold a session the server no longer
      // tracks. The flag stays set from the session read until the new
      // checkout is stored (it is cleared below only if no new one was made),
      // and meanwhile the others get the same session.
      let replace = false;
      if (open.replacing !== true && canStartOver(open)) {
        open.replacing = true;
        replace = await sessionHoldsNoPayment(client, open.sessionId); // never throws
        if (!replace) open.replacing = false;
      }
      if (!replace) {
        res.status(200).json({ session_id: open.sessionId });
        return;
      }
    }
    let replaced = false;
    try {
      replaced = await startCheckout(req, res);
    } finally {
      // No new checkout was stored: the old one may be replaced again later.
      // Once replaced, the old record stays retired (its browser now holds
      // the new cookie).
      if (open !== undefined && !replaced) open.replacing = false;
    }
  });

  /** Make a new checkout and set its cookie. True when one was stored. */
  async function startCheckout(req: Request, res: Response): Promise<boolean> {
    if (!hasRoomForCheckout()) {
      res.status(503).json({ error: MESSAGES.tooManyCheckouts });
      return false;
    }

    // Stand-ins for YOUR order id and customer id. In a real app, create the
    // order first and use its id, and use the signed-in customer's own id.
    const orderId = `order_${randomUUID()}`;
    const buyerId = `cus_${randomUUID()}`;
    try {
      const session = await client.sessions.create(
        {
          amount: AMOUNT,
          currency: CURRENCY,
          // The card saved on this session is saved for this customer, made on
          // THIS server: never a value from the browser.
          buyerId,
          // Tag the session so it's identifiable in your dashboard.
          metadata: { sample: "checkout-embedded", order_id: orderId },
        },
        // Key on YOUR order id. Here orderId is made per new checkout, so this only dedupes the SDK's own retry of this call. With your own order id, a browser that lost its cookie gets the same session too.
        { idempotencyKey: `session:${orderId}` },
      );

      const checkoutId = randomUUID();
      checkouts.set(checkoutId, { sessionId: session.id, buyerId, expiresAt: session.expiresAt });
      // The cookie is the only thing that lets a browser charge THIS
      // checkout. httpOnly: page scripts cannot read it. sameSite "lax": a
      // cross-site POST to /api/charge does not carry it. secure: whenever
      // THIS request arrived over HTTPS (`req.secure`; behind a
      // TLS-terminating proxy that needs `trustProxy`, see AppDeps).
      res.cookie(COOKIE, checkoutId, {
        httpOnly: true,
        sameSite: "lax",
        secure: req.secure,
        path: "/",
      });
      // session.id (vp_cs_*) is the only field the browser needs. It is
      // safe to expose. Do not forward the whole session object.
      res.status(201).json({ session_id: session.id });
      return true;
    } catch (err) {
      logUpstreamError("create-session", err);
      res.status(statusFor(err)).json({ error: MESSAGES.sessionNotCreated });
      return false;
    }
  }

  /**
   * Charge a tokenized card server-side. Called ONLY on the tokenize-only
   * flow, where the browser's submit resolved with a `vp_pmt_*` token and
   * the actual money movement happens here.
   *
   * Do NOT call this on a charge-and-save session: there the embed already
   * charged the buyer at submit, so charging the token here would charge
   * them twice. The browser discriminates the submit result and only POSTs
   * here when it received a token (see public/checkout.js). The `sessionId`
   * sent below makes the server refuse it too.
   */
  //
  // ⚠ Before deploying a route like this, rate-limit it (per buyer and per IP)
  // and put your bot / card-testing protection in front of it. It moves money
  // with your secret key on every call, which is exactly what card testers
  // look for. This dev stub deliberately has neither.
  app.post("/api/charge", async (req: Request, res: Response) => {
    const checkout = readCheckout(req);
    if (checkout === undefined) {
      res.status(409).json({
        error: "No checkout on this server for this browser. Create a checkout session first.",
      });
      return;
    }
    const token: unknown = req.body?.token;
    if (typeof token !== "string" || !/^vp_pmt_(test|live)_[A-Za-z0-9_-]+$/.test(token)) {
      res.status(400).json({ error: "A vp_pmt_* token is required." });
      return;
    }

    // ⛔ ONE LIVE CHARGE PER CHECKOUT, enforced HERE. The idempotency key only
    // protects a retry of the SAME token; a buyer whose page lost the answer
    // and pays again sends a NEW token, so a new key, so a second real charge.
    // The `sessionId` guard does not cover it either: it refuses a charge only
    // when the session itself charged at submit. So this server refuses a
    // second charge while the checkout has one in flight, one whose answer was
    // lost, or one that did not fail. Each refusal says `outcome_unknown`,
    // which tells the page not to offer Pay again.
    if (checkout.charging === true || checkout.chargeUnresolved === true) {
      res.status(409).json({
        error: "A payment for this checkout is in progress or its result is not known yet.",
        code: "checkout_charge_unresolved",
        outcome_unknown: true,
      });
      return;
    }
    checkout.charging = true;
    try {
      if (checkout.intentId !== undefined) {
        const previous = await client.paymentIntents.retrieve(checkout.intentId);
        if (outcomeForIntent(previous.status) !== "failed") {
          checkout.charging = false;
          res.status(409).json({
            error: "This checkout already has a payment that did not fail.",
            code: "checkout_already_charged",
            outcome_unknown: true,
          });
          return;
        }
      }
    } catch (err) {
      checkout.charging = false;
      logUpstreamError("previous-charge read", err);
      // Nothing new was sent, so this is not an unknown outcome.
      res.status(statusFor(err)).json({ error: MESSAGES.previousChargeUnread, outcome_unknown: false });
      return;
    }

    try {
      // Charge the token through the SDK's typed paymentIntents.create.
      // Don't hand-roll a fetch. The payment-method handle travels as
      // `paymentMethod: { id }`, which the SDK serializes to the documented
      // `payment_method: { id }` wire field.
      const intent = await client.paymentIntents.create(
        {
          amount: AMOUNT,
          currency: CURRENCY,
          // captureMethod defaults to "automatic" (auth + capture in one call).
          paymentMethod: { id: token },
          // ⛔ The token came from the browser. Name this checkout's customer
          // on every charge of a saved card: the API refuses a card that was
          // saved for a different customer (404 payment_method_not_found), so
          // a token from another checkout cannot be charged here.
          buyerId: checkout.buyerId,
          // Arms the server's double-charge guard: if this session already
          // charged the buyer when the form was submitted, this charge is
          // refused instead of billing the card twice. Send it only for this
          // session's own purchase; omit it on a later, separate purchase (an
          // upsell, a renewal), which it would get refused.
          sessionId: checkout.sessionId,
          metadata: { sample: "checkout-embedded" },
        },
        {
          // One key per logical charge, reused verbatim on a retry of the SAME
          // charge, so a retried request can never charge twice. A new card is
          // a new token and therefore a new charge. From 28 October 2026 the
          // API refuses a charge sent without a key.
          idempotencyKey: `checkout-embedded:${checkout.sessionId}:${token}:charge`,
        },
      );
      checkout.intentId = intent.id;
      checkout.lastChargeFailed = outcomeForIntent(intent.status) === "failed";
      res.status(201).json({
        intent_id: intent.id,
        status: intent.status,
        outcome: outcomeForIntent(intent.status),
      });
    } catch (err) {
      // Anything but an answered refusal may have moved money and left no
      // intent id to read: lock the checkout until a person or the webhook says.
      const answered = answeredRefusal(err);
      if (!answered) checkout.chargeUnresolved = true;
      logUpstreamError("charge", err);
      res.status(statusFor(err)).json({
        error: answered ? MESSAGES.chargeRefused : MESSAGES.chargeUnknown,
        outcome_unknown: !answered,
      });
    } finally {
      checkout.charging = false;
    }
  });

  app.use(express.static(path.join(__dirname, "public")));

  /**
   * Capture (take) the money of a HELD payment: a session created with
   * `captureMethod: "manual"`, whose payment the buyer authorized and your shop
   * collects when it ships. Do not count on a webhook for a hold: capture from
   * your shop's system (a `payment_intent.authorized` webhook, where your
   * endpoint subscribes to it, only tells you the hold was placed). An unused
   * hold lapses (commonly about 7 days, sooner for some cards), so the shop
   * must capture it.
   *
   * ⛔ Your shop's order system calls this, never the buyer's browser: the
   * request must carry `Authorization: Bearer <shopToken>` (VON_PAY_SHOP_TOKEN),
   * and the route is off without one. A buyer who could call it could take
   * their own hold early, before your review or stock check.
   *
   * ⛔ The payment to capture never comes from the request. The server reads
   * the session with the secret key and captures only the payment that session
   * names, only while the session says the money is `held`.
   *
   * Body: `{ "session_id": "vp_cs_..." }`, the session your order recorded.
   * ⚠ Keep the token out of browsers and logs, and rate-limit this route.
   */
  const capturing = new Set<string>();
  /** Capture attempts per session: a new key only after an answered refusal. */
  const captureAttempts = new Map<string, number>();
  // A short token can be guessed online, so one under 32 characters keeps the
  // route off (generate one with `openssl rand -hex 32`).
  const shopTokenOk = typeof shopToken === "string" && shopToken.trim().length >= 32;
  if (shopToken && !shopTokenOk) {
    console.error("[checkout-embedded] VON_PAY_SHOP_TOKEN is shorter than 32 characters: POST /api/capture stays off.");
  }
  const shopTokenDigest = shopTokenOk ? createHash("sha256").update(shopToken).digest() : undefined;

  app.post("/api/capture", async (req: Request, res: Response) => {
    if (shopTokenDigest === undefined) {
      res.status(404).json({ error: "Capture is off. Set VON_PAY_SHOP_TOKEN to turn it on." });
      return;
    }
    const header = req.headers.authorization ?? "";
    const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (!timingSafeEqual(createHash("sha256").update(given).digest(), shopTokenDigest)) {
      res.status(401).json({ error: "Not authorized." });
      return;
    }
    const sessionId: unknown = req.body?.session_id;
    if (typeof sessionId !== "string" || !/^vp_cs_(test|live)_[A-Za-z0-9_-]+$/.test(sessionId)) {
      res.status(400).json({ error: "A vp_cs_* session_id is required." });
      return;
    }
    if (capturing.has(sessionId)) {
      res.status(409).json({ error: "A capture for this session is in progress.", code: "capture_in_progress" });
      return;
    }
    capturing.add(sessionId);
    try {
      let session;
      try {
        session = await client.sessions.get(sessionId);
      } catch (err) {
        logUpstreamError("session read before capture", err);
        res.status(statusFor(err)).json({ error: MESSAGES.sessionUnread, outcome_unknown: false });
        return;
      }
      if (session.paymentStatus !== "held") {
        // Paid, unpaid or cancelled: nothing to capture. Decide from the status,
        // never from a payment id being present.
        res.status(409).json({ error: "Nothing is held on this session.", code: "nothing_held", payment_status: session.paymentStatus ?? null });
        return;
      }
      const intentId = session.paymentIntentId;
      if (typeof intentId !== "string" || intentId.length === 0) {
        // Not recorded yet (read again in a moment), or more than one payment on
        // the session: check them by hand rather than capturing either.
        res.status(409).json({ error: "The held payment is not identified yet. Check the payments before capturing.", code: "hold_not_identified" });
        return;
      }
      const attempt = captureAttempts.get(sessionId) ?? 1;
      try {
        const intent = await client.paymentIntents.capture(intentId, {}, {
          // The same key on a repeat of this attempt, so a lost answer can never
          // capture twice. A new key only after the API answered a refusal (the
          // old key would replay that refusal while the hold still stands).
          idempotencyKey: `checkout-embedded:${intentId}:capture:${attempt}`,
        });
        for (const c of checkouts.values()) {
          if (c.sessionId === sessionId) {
            c.intentId = intentId;
            c.lastChargeFailed = false;
          }
        }
        res.status(200).json({ intent_id: intent.id, status: intent.status, outcome: outcomeForIntent(intent.status) });
      } catch (err) {
        logUpstreamError("capture", err);
        const answered = answeredRefusal(err);
        // ⛔ A new key is safe only because an answered refusal moved no money.
        // Keep answeredRefusal strict: if it ever counted an ambiguous answer as
        // a refusal, the next attempt's new key could capture a second time.
        if (answered) captureAttempts.set(sessionId, attempt + 1);
        res.status(statusFor(err)).json({
          error: answered ? MESSAGES.captureRefused : MESSAGES.captureUnknown,
          // Unknown: read the payment back before trying again. A repeat uses the
          // same key, so it returns the first capture's answer.
          outcome_unknown: !answered,
        });
      }
    } finally {
      capturing.delete(sessionId);
    }
  });

  return app;
}

// ── Error helpers ─────────────────────────────────────────────────────
// The browser gets the status and one fixed sentence per outcome. The API's
// own error text stays in the server log (logUpstreamError): it is written
// for you, the developer, and can name request ids, codes or settings that a
// buyer's browser has no use for.

const MESSAGES = {
  sessionNotCreated: "Could not start the checkout. Please try again later.",
  tooManyCheckouts: "Too many checkouts. Please try again later.",
  previousChargeUnread: "Could not check this checkout's earlier payment. Nothing new was charged. Please try again.",
  chargeRefused: "The payment was not accepted, and the card was not charged. Try again or use another card.",
  chargeUnknown: "We could not confirm whether the card was charged. Please do not pay again.",
  sessionUnread: "Could not read this checkout's session. Nothing was captured. Please try again.",
  captureRefused: "The capture was not accepted. Nothing was taken.",
  captureUnknown: "We could not confirm whether the capture went through. Read the payment before trying again.",
} as const;

/**
 * An answered refusal moved no money: a 4xx that is not "reconcile", and not
 * 408 (timeout), 409 (conflict) or 499 (closed connection). A 409 says another
 * attempt exists on this payment: one with the same key still running
 * (charge_already_in_flight), or a payment this checkout already placed. The
 * earlier attempt may have charged the card, so a new card (a new token, a new
 * key) could charge the buyer twice. Anything else (a 409, "reconcile", a 5xx,
 * a network failure) may have moved money.
 */
function answeredRefusal(err: unknown): boolean {
  return (
    err instanceof VonPayError &&
    err.status >= 400 &&
    err.status < 500 &&
    err.status !== 408 &&
    err.status !== 409 &&
    err.status !== 499 &&
    err.nextAction !== "reconcile"
  );
}

function statusFor(err: unknown): number {
  if (err instanceof VonPayError && typeof err.status === "number") {
    return err.status >= 400 && err.status < 600 ? err.status : 502;
  }
  return 502;
}

function logUpstreamError(op: string, err: unknown): void {
  if (err instanceof VonPayError) {
    console.error(`[${op}] VonPayError`, {
      status: err.status,
      code: err.code,
      message: err.message,
    });
  } else {
    // The message only: a raw error object can carry request details (headers,
    // a key) that do not belong in your logs.
    console.error(`[${op}] error`, err instanceof Error ? err.message : String(err));
  }
}
