/**
 * - `paid`: one payment went through. A partial refund keeps this status and
 *   records `refundedAmount`. ⛔ A paid link stays paid: another payment seen
 *   for it later is kept in `otherPayments` and sets `needsReview`.
 * - `refunded`: that one payment has been refunded in full.
 * - `needs_review`: a link nobody had paid got events that do not add up to
 *   one payment as priced, so a person must look before acting on it: read
 *   `reviewNote` and `otherPayments` first.
 */
export type LinkStatus = "pending" | "paid" | "failed" | "refunded" | "needs_review";

/** A payment on this link other than the one in `PayLink.transactionId`. */
export interface OtherPayment {
  transactionId: string;
  /** Refunded so far on this payment, in minor units. */
  refundedAmount: number;
}

/** What `charge.refunded` says about one refund. Amounts are in minor units. */
export interface RefundReport {
  transactionId?: string;
  /** Total refunded on the payment, including this refund. Null means unknown, not zero. */
  refundedTotal: number | null;
  /** What this refund moved. Null means unknown, not zero. */
  refundAmount: number | null;
  /** The payment's full amount before any refund. */
  originalAmount: number | null;
}

export interface PayLink {
  id: string;
  sessionId: string;
  checkoutUrl: string;
  amount: number;
  currency: string;
  description: string;
  status: LinkStatus;
  createdAt: string;
  expiresAt: string;
  /** The confirm page read this link's session as paid, so it is never freed, even if its webhook is missing. */
  seenPaid?: boolean;
  /** The payment that paid this link. */
  transactionId?: string;
  /** The payment intent (`vpi_*`) of a kept late payment that paid this link. `charge.late_payment_kept` is keyed by it. */
  paymentIntentId?: string;
  /** Refunded so far on `transactionId`, in minor units. */
  refundedAmount?: number;
  /** Every other payment seen for this link. Any entry means a person must look. */
  otherPayments?: OtherPayment[];
  /**
   * A person must look at this paid (or refunded) link: another payment, or a
   * refund of one, was seen beside the payment that paid it. The status stays
   * what that payment says; the list and detail pages show the flag.
   */
  needsReview?: boolean;
  /** Why the link needs review, when `otherPayments` alone does not say. */
  reviewNote?: string;
}

// Dev-only in-memory store. In production, swap for Postgres / SQLite / Redis
// and make sure link rows are scoped to the authenticated merchant operator.
// Held on `globalThis` so the API routes and the pages (which Next.js may load
// as separate modules) all see the same links; the confirm page depends on it.
const holder = globalThis as typeof globalThis & {
  __vonpaySamplePayLinks?: Map<string, PayLink>;
  __vonpaySamplePayLinkWebhookEvents?: Map<string, EventState>;
};
const store = (holder.__vonpaySamplePayLinks ??= new Map<string, PayLink>());

/**
 * ⚠ In memory, so a flood of new links grows the store. At the cap
 * `POST /api/links` first frees old UNPAID links, then refuses a new link (503)
 * rather than forget one a buyer may be paying. The cap protects this process's
 * memory; it is not a rate limit. A real app keeps links in its database.
 */
export const MAX_LINKS = 10_000;

/**
 * How long after its session expired an unpaid link is kept. A payment can
 * still complete after the session's time limit: the API keeps a payment that
 * is waiting on the bank open for up to 24 hours past it, and not every late
 * payment is refunded automatically. Its webhook is then retried for about 79
 * hours. So about 103 hours, rounded up to five days.
 */
export const FREE_AFTER_EXPIRY_MS = 5 * 24 * 60 * 60 * 1000;

/**
 * Forget links nobody can pay any more: pending or failed, with a session that
 * expired more than FREE_AFTER_EXPIRY_MS ago. ⛔ A paid, refunded or
 * needs_review link is never freed, whatever its age, nor one the confirm page
 * saw paid.
 */
export function freeExpiredLinks(now = Date.now()): void {
  for (const [id, link] of store) {
    if ((link.status !== "pending" && link.status !== "failed") || link.seenPaid === true) continue;
    // An unreadable time is NaN, and no comparison with NaN is true: kept.
    if (Date.parse(link.expiresAt) + FREE_AFTER_EXPIRY_MS < now) store.delete(id);
  }
}

/** Room for one more link. Looks for links to free only when the store is full. */
let lastLook = 0;
export function hasRoomForLink(): boolean {
  // At most one look a second: while the store is full of recent links, a look frees nothing.
  if (store.size >= MAX_LINKS && Date.now() - lastLook >= 1_000) {
    lastLook = Date.now();
    freeExpiredLinks();
  }
  return store.size < MAX_LINKS;
}

/** Where a webhook event (`vp_evt_*`) stands: a delivery is handling it now, or it was handled. */
export type EventState = "handling" | "handled";
// Webhook event ids, claimed before they are handled. In production keep
// these in a table with a UNIQUE index on the event id (see claimEvent): this
// Map forgets everything on restart and is not shared between instances. It
// keeps the newest HANDLED_EVENT_CAP ids, so a flood of signed deliveries
// cannot grow it without limit.
export const HANDLED_EVENT_CAP = 10_000;
const webhookEvents = (holder.__vonpaySamplePayLinkWebhookEvents ??= new Map<string, EventState>());

/**
 * Claim a webhook event BEFORE acting on it.
 * - "claimed": this delivery now holds the event. Handle it, then call
 *   `finishEvent`, or `releaseEvent` if the handler fails.
 * - "handling": another delivery of the same event is being handled now.
 * - "handled": the event was handled already.
 *
 * ⛔ Claim first. "Check, act, then record" lets a slow handler and a
 * redelivery (sent because the first answer was slow) both pass the check and
 * both act. In a database the claim is one insert into a table with a UNIQUE
 * event id, as `handling`: a second insert of the same id fails.
 */
export function claimEvent(eventId: string): "claimed" | EventState {
  const state = webhookEvents.get(eventId);
  if (state !== undefined) return state;
  if (webhookEvents.size >= HANDLED_EVENT_CAP) {
    // Forget the oldest id (a Map iterates in insertion order). ⚠️ A forgotten
    // id reads as new again if it is ever redelivered: one more reason to keep
    // these in a database table in production.
    const oldest = webhookEvents.keys().next().value;
    if (oldest !== undefined) webhookEvents.delete(oldest);
  }
  webhookEvents.set(eventId, "handling");
  return "claimed";
}

/**
 * Record a claimed event as handled. Call this only AFTER the handler has
 * finished without throwing. If it were recorded as handled on arrival, a
 * handler that fails part-way would leave it marked, and every redelivery
 * (including a manual resend) would be dropped as a duplicate.
 */
export function finishEvent(eventId: string): void {
  webhookEvents.set(eventId, "handled");
}

/**
 * Give back the claim of an event whose handler failed, so its redelivery runs
 * the handler again. A handled event stays handled.
 */
export function releaseEvent(eventId: string): void {
  if (webhookEvents.get(eventId) === "handling") webhookEvents.delete(eventId);
}

/** Peek: was this webhook event handled to completion? Does not claim it. */
export function eventAlreadyHandled(eventId: string): boolean {
  return webhookEvents.get(eventId) === "handled";
}

export function saveLink(link: PayLink): void {
  store.set(link.id, link);
}

export function getLink(id: string): PayLink | undefined {
  return store.get(id);
}

/** The link a checkout session was created for, or undefined if it is not one of yours. */
export function getLinkBySessionId(sessionId: string): PayLink | undefined {
  for (const link of store.values()) {
    if (link.sessionId === sessionId) return link;
  }
  return undefined;
}

export function listLinks(): PayLink[] {
  return Array.from(store.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function isKnownPayment(link: PayLink, transactionId: string | undefined): boolean {
  if (transactionId === undefined) return false;
  return (
    transactionId === link.transactionId ||
    (link.otherPayments ?? []).some((p) => p.transactionId === transactionId)
  );
}

/** A copy of the link, so a failed store write leaves the stored link as it was. */
function copyOf(link: PayLink): PayLink {
  return { ...link, otherPayments: link.otherPayments?.map((p) => ({ ...p })) };
}

/**
 * Hands a link to a person for a payment that is not the one it already holds.
 * ⛔ A paid (or refunded) link keeps its status: the payment that paid it still
 * stands, so the link is flagged (`needsReview`), never moved back. A link
 * nobody had paid goes to `needs_review`.
 */
function flagForReview(link: PayLink): void {
  if (link.status === "pending" || link.status === "failed") link.status = "needs_review";
  else if (link.status === "paid" || link.status === "refunded") link.needsReview = true;
}

/** Records a payment that is not the one the link already holds, and flags the link for a person. */
function addUnmatchedPayment(link: PayLink, transactionId: string | undefined, noIdNote: string): void {
  flagForReview(link);
  if (transactionId) {
    link.otherPayments = [...(link.otherPayments ?? []), { transactionId, refundedAmount: 0 }];
  } else {
    link.reviewNote = noIdNote;
  }
}

/**
 * Why a reported payment is not this link's payment as priced, or null when it
 * is. An amount or currency nobody reported is not proof of a match: the
 * webhook route reads the session when the event leaves one out, and what is
 * still unknown after that goes to a person.
 */
function notAsPriced(link: PayLink, paid: { amount: number | null; currency: string | null }): string | null {
  // `typeof`, not `!== null`: an event from an older server can leave a field out.
  if (typeof paid.amount !== "number" || typeof paid.currency !== "string") {
    return "A payment was reported without its amount or currency; check it before you fulfil.";
  }
  if (paid.amount !== link.amount || paid.currency.toUpperCase() !== link.currency.toUpperCase()) {
    return `A payment of ${paid.amount} ${paid.currency} (minor units) was reported; the link asks for ${link.amount} ${link.currency}.`;
  }
  return null;
}

/**
 * Set a link's status from `charge.succeeded` or `charge.failed`.
 *
 * ⛔ A payment that went through is never undone by a failure. Webhooks can
 * arrive late and out of order, and one link can see a failed attempt (a
 * declined card) as well as the payment that went through. A `charge.failed`
 * that lands after `charge.succeeded` must not turn a paid link back into a
 * failed one, or the merchant chases a buyer who has already paid.
 *
 * ⛔ A second success is not always a repeat. The same transaction id is the
 * same payment reported again: nothing changes. A different id is a SECOND
 * payment by this buyer (a payment form left open in another tab, say): the
 * link stays paid, keeps both ids and is flagged for a person (`needsReview`).
 * An event with no id cannot be shown to be the same payment, so it is
 * flagged too.
 *
 * This is the link's own claim on its payment, keyed on the LINK: only a
 * pending or failed link moves to `paid`, so two events about one payment
 * (two event ids, or two deliveries handled at once) cannot pay it twice. In a
 * database make that move one conditional update (`... SET status = 'paid'
 * WHERE id = $1 AND status IN ('pending', 'failed')`), and act on the payment
 * only when it changed a row.
 *
 * `paid` is what the payment was for. Pass it with every success: a success
 * without it, or without its amount or currency, goes to a person
 * (`needs_review`, or flagged on a link already paid).
 */
export function updateStatus(
  sessionId: string,
  status: "paid" | "failed",
  transactionId?: string,
  paid?: { amount: number | null; currency: string | null },
): PayLink | undefined {
  const link = getLinkBySessionId(sessionId);
  if (!link) return undefined;

  const unpaidNow = link.status === "pending" || link.status === "failed";
  // A repeat of a payment already recorded changes nothing, whatever figures it
  // carries: checked first, so a redelivery can never move a paid link.
  if (status === "paid" && !unpaidNow && isKnownPayment(link, transactionId)) return link;

  // ⛔ A success for a different amount or currency than the link asked for,
  // or one whose amount nobody can tell, is not this link's payment as
  // priced: a person checks it before anything ships. On a link already paid
  // it is a second payment, kept beside the first for a person to check: the
  // link stays paid.
  const mismatch = status === "paid" ? notAsPriced(link, paid ?? { amount: null, currency: null }) : null;
  if (mismatch !== null) {
    const next = copyOf(link);
    flagForReview(next);
    next.reviewNote = mismatch;
    if (transactionId && !isKnownPayment(next, transactionId)) {
      if (next.transactionId === undefined) next.transactionId = transactionId;
      else next.otherPayments = [...(next.otherPayments ?? []), { transactionId, refundedAmount: 0 }];
    }
    store.set(next.id, next);
    return next;
  }

  if (status === "failed") {
    if (link.status !== "pending") return link;
    const next = copyOf(link);
    next.status = "failed";
    store.set(next.id, next);
    return next;
  }

  const unpaid = link.status === "pending" || link.status === "failed";
  if (!unpaid && isKnownPayment(link, transactionId)) return link;

  const next = copyOf(link);
  if (unpaid) {
    next.status = "paid";
    if (transactionId) next.transactionId = transactionId;
  } else {
    addUnmatchedPayment(next, transactionId, "A payment was reported with no transaction id.");
  }
  store.set(next.id, next);
  return next;
}

/**
 * Record a `charge.refunded` on the link.
 *
 * ⛔ A refund is matched to a payment, not to the link. Only a refund of the
 * payment that paid this link can make it `refunded`. A refund of any other
 * payment leaves that payment standing: an automatic refund of a second payment
 * looks like any other refund, and marking the link refunded would tell the
 * merchant that a paid order is not paid.
 *
 * Refunds and successes can arrive out of order. A refund of a payment not seen
 * yet on an unpaid link counts as that payment, so its late `charge.succeeded`
 * is a repeat. A late partial refund cannot lower the total already recorded.
 */
export function recordRefund(sessionId: string, refund: RefundReport): PayLink | undefined {
  const link = getLinkBySessionId(sessionId);
  if (!link) return undefined;
  const next = copyOf(link);
  const id = refund.transactionId;

  if (id && !next.transactionId && (next.status === "pending" || next.status === "failed")) {
    next.status = "paid";
    next.transactionId = id;
  }

  if (!isKnownPayment(next, id)) {
    addUnmatchedPayment(next, id, "A refund could not be matched to a payment.");
  }
  if (!id) {
    store.set(next.id, next);
    return next;
  }

  const other = next.otherPayments?.find((p) => p.transactionId === id);
  const refundedSoFar = (other ? other.refundedAmount : next.refundedAmount) ?? 0;
  const total =
    refund.refundedTotal !== null
      ? Math.max(refundedSoFar, refund.refundedTotal)
      : refund.refundAmount !== null
        ? refundedSoFar + refund.refundAmount
        : null;

  if (total === null) {
    // Neither amount is known. Do not guess: a person checks the payment.
    flagForReview(next);
    next.reviewNote = "A refund of an unknown amount was reported.";
  } else if (other) {
    other.refundedAmount = total;
  } else {
    next.refundedAmount = total;
    if (next.status === "paid" && total >= (refund.originalAmount ?? next.amount)) {
      next.status = "refunded";
    }
  }
  store.set(next.id, next);
  return next;
}

/**
 * Record a `charge.late_payment_kept`: late money that you kept. Its automatic
 * give-back failed, and Von Payments recorded your decision to keep it. No
 * money moves on this event. The money is recorded as kept against the
 * payment (`paymentIntentId`, the event's `payment_intent_id`). A link still
 * pending or failed was paid after all, late: it goes to `needs_review`, and a
 * person checks it and fulfils it. ⛔ Do NOT refund it yourself, and do not
 * treat it as a new sale. If you did not mean to keep it, contact Von
 * Payments. On a link that a different payment already paid, the link stays
 * paid: the kept payment is listed under it and flagged for a person, with
 * the same rule (record it, do not refund it).
 *
 * Finding the link by `sessionId` is safe: only a pending or failed link
 * changes status, and a paid one keeps its status. The SDK keys this event by
 * `payment_intent_id`.
 */
export function recordLatePaymentKept(
  sessionId: string,
  transactionId: string | undefined,
  paymentIntentId?: string,
): PayLink | undefined {
  const link = getLinkBySessionId(sessionId);
  if (!link) return undefined;
  if (link.status === "pending" || link.status === "failed") {
    const next = copyOf(link);
    next.status = "needs_review";
    next.reviewNote =
      "A late payment for this link was kept. Record it against the payment and fulfil the order. Do not refund it.";
    if (transactionId) next.transactionId = transactionId;
    if (paymentIntentId) next.paymentIntentId = paymentIntentId;
    store.set(next.id, next);
    return next;
  }
  if (isKnownPayment(link, transactionId)) return link;
  const next = copyOf(link);
  addUnmatchedPayment(next, transactionId, "A late payment was kept with no transaction id.");
  const kept =
    "A late payment for this link was kept, beside the payment that paid it. Record it against its payment. Do not refund it.";
  next.reviewNote = next.reviewNote ? `${next.reviewNote} ${kept}` : kept;
  store.set(next.id, next);
  return next;
}
