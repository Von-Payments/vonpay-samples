import Link from "next/link";
import { notFound } from "next/navigation";
import { VonPayCheckout } from "@vonpay/checkout-node";
import { getTenant, getTenantCredentials } from "@/lib/tenants";
import { appUrl } from "@/lib/app-url";
import { readOnce } from "@/lib/confirm-cache";
import { getOrderBySession } from "@/lib/orders";
import { formatMinorAmount } from "@/lib/money";

interface Props {
  params: Promise<{ merchantId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ConfirmPage({ params, searchParams }: Props) {
  const { merchantId } = await params;
  const tenant = getTenant(merchantId);
  if (!tenant) notFound();

  // Coerce searchParams into the flat string-keyed shape the SDK expects.
  const sp = await searchParams;
  const params2: Record<string, string> = {};
  for (const [k, v] of Object.entries(sp)) {
    if (typeof v === "string") params2[k] = v;
  }

  // ⚠️ Match the return to an order YOUR platform created for THIS tenant,
  // before anything else. `confirmReturn` answers "did this session succeed?"
  // for ANY session on the tenant's account. Without this check, a success URL
  // copied from another paid order of the same tenant (a cheap one, say)
  // would show "Payment captured" for this one. So the session must have an
  // order record on your server, and that record must belong to this tenant.
  // Its amount and currency go to `confirmReturn` below (`expectedAmount` +
  // `expectedCurrency`), which refuses a session for a different figure.
  const returnedSession = params2.session ?? "";
  const order = returnedSession ? getOrderBySession(returnedSession) : undefined;
  if (!order || order.tenantId !== merchantId) {
    return <NotMatched tenantId={merchantId} tenantName={tenant.name} />;
  }

  const baseUrl = appUrl();
  // Only the API key is needed here: the confirm page does not verify the
  // return signature (see the note at `confirmReturn` below).
  const { vpSk } = getTenantCredentials(merchantId);

  // Confirm SERVER-SIDE against the tenant's own credentials.
  //
  // ⚠️ Do NOT verify the signature and then read `status` out of the query
  // string. The signature proves the redirect is AUTHENTIC, and the status it
  // carries is a snapshot from the moment of redirect — it is not a live
  // reading. The same signed URL stays replayable for its whole max-age window
  // and keeps reporting the same thing. `confirmReturn` verifies the signature
  // AND re-reads the session from the API, which is what "did they pay?"
  // actually means. The SDK auto-detects v1 vs v2 from the `sig` prefix; the v2
  // options below are ignored by a v1 signature.
  let outcome;
  try {
    // Constructed INSIDE the try: the constructor throws on a missing or
    // malformed tenant key, and outside it that becomes a framework 500 for a
    // buyer who has just paid — bypassing the friendly page below.
    // Shorter than the SDK's defaults (30 s a try, 2 retries): a person is
    // waiting on this page, and it only reads.
    const vonpay = new VonPayCheckout({ apiKey: vpSk, timeout: 10_000, maxRetries: 1 });
    // ⚠️ NO `secret` ARGUMENT, DELIBERATELY. Returns are signed with a
    // PLATFORM-WIDE secret that no merchant holds — holding it would let any
    // merchant forge any other merchant's confirmations. Passing a per-merchant
    // `ss_*` here buys a check that can only ever FAIL, and gating the page on
    // that failure renders "invalid signature" to a buyer who just paid.
    // `signatureValid` is `null` here (not checked); the authenticated session
    // read is what answers "did this buyer pay".
    // One read per session for a few seconds, however often this public page is
    // opened (see lib/confirm-cache.ts). Keyed on the tenant too: its own key
    // makes the read.
    outcome = await readOnce(`${merchantId} ${returnedSession}`, () =>
      vonpay.sessions.confirmReturn(params2, undefined, {
        expectedSuccessUrl: `${baseUrl}/tenants/${merchantId}/confirm`,
        expectedKeyMode: vpSk.includes("_test_") ? "test" : "live",
        expectedAmount: order.amount,
        expectedCurrency: order.currency,
      }),
    );
    // Never freed from here on, even if its webhook is missing. This page never
    // sets the order's status: the webhook decides that.
    if (outcome.paid) order.seenPaid = true;
  } catch (err) {
    // Log it: a revoked tenant key would otherwise show every one of that
    // tenant's buyers a soft error forever, with nothing in your logs.
    console.error(
      `Return confirmation failed for tenant ${merchantId}:`,
      err instanceof Error ? err.message : String(err),
    );
    // We could not CHECK. That is not the same as "they did not pay", so do
    // not tell the buyer their payment failed.
    return (
      <div className="card">
        <h1 style={{ marginTop: 0 }}>We could not confirm this payment just now</h1>
        <p className="muted">
          No action needed — if the buyer was charged, the order is safe. The
          webhook will settle it. Please refresh in a moment.
        </p>
        <Link href={`/tenants/${merchantId}`} className="btn">
          ← Back to {tenant.name}
        </Link>
      </div>
    );
  }

  // Not this order's payment: the session was for a different amount or
  // currency. Checked before the status, so a paid session for another figure
  // never reads as paid here.
  if (outcome.reason === "amount_mismatch") {
    console.error(
      `Return for tenant ${merchantId}, order ${order.orderId}: the session's amount does not match the order; not shown as paid.`,
    );
    return <NotMatched tenantId={merchantId} tenantName={tenant.name} />;
  }

  // ⚠️ IN FLIGHT is not DECLINED. On the 3-D Secure path the buyer is returned
  // here BEFORE the charge settles, so this is the ordinary case there, not an
  // edge case. Showing a failure to a buyer whose card IS being charged is how
  // they end up paying twice. The webhook settles it; never offer a "pay again"
  // affordance from this branch.
  if (outcome.reason === "still_pending") {
    return (
      <div className="card">
        <h1 style={{ marginTop: 0 }}>Confirming this payment…</h1>
        <p className="muted">
          The buyer&apos;s bank is still finishing this off. They do not need to
          pay again — {tenant.name} will receive the webhook as soon as it
          completes.
        </p>
        <Link href={`/tenants/${merchantId}`} className="btn">
          ← Back to {tenant.name}
        </Link>
      </div>
    );
  }

  // ⚠️ RETURNED is not DECLINED. The buyer paid and the money went back, so this
  // is neither a failure nor a reason to offer "pay again". Do not fulfil.
  if (outcome.reason === "refunded") {
    return (
      <div className="card">
        <h1 style={{ marginTop: 0 }}>This payment was returned</h1>
        <p className="muted">
          The payment for this order went back to the buyer. There is nothing to
          pay. {tenant.name} can check the refund in its records.
        </p>
        <Link href={`/tenants/${merchantId}`} className="btn">
          ← Back to {tenant.name}
        </Link>
      </div>
    );
  }

  // ⚠️ `needsReview` is still a payment, but hold the fulfilment and look first.
  // `second_payment`: two payments on this session, so check both before you ship
  // or refund. `refund_state_unknown`: the refund totals were not sent, which is
  // normal for a few moments after a payment and while a hold is open.
  if (outcome.needsReview) {
    console.warn(
      `Return for tenant ${merchantId}, order ${order.orderId} needs review: ${outcome.reviewReason}`,
    );
  }

  // `outcome.status` is the server's reading, not the query string's snapshot.
  const status = outcome.status ?? "unknown";
  const sessionId = outcome.sessionId ?? params2.session ?? "";
  const txId = outcome.transactionId ?? "";
  // ⚠️ Render the SERVER's amount, never `amount` from the redirect query
  // string. The query string is buyer-controlled and unauthenticated: anyone
  // can complete a real 1-unit payment and then edit the URL to show a
  // confirmation for any figure they like. `outcome.amount` came back from the
  // authenticated session read.
  const displayAmount =
    typeof outcome.amount === "number" && typeof outcome.currency === "string"
      ? formatMinorAmount(outcome.amount, outcome.currency)
      : "—";

  return (
    <>
      <div style={{ marginBottom: "1rem", fontSize: 13 }}>
        <Link href={`/tenants/${merchantId}`} style={{ color: "#6b6b70", textDecoration: "none" }}>
          ← {tenant.name}
        </Link>
      </div>

      <div className="card">
        <h1 style={{ marginTop: 0, fontSize: 22, fontWeight: 700 }}>
          {outcome.needsReview
            ? "Payment received, being checked"
            : status === "succeeded"
              ? "Payment captured"
              : `Status: ${status}`}
        </h1>
        <p className="muted">
          Tenant: <strong style={{ color: "#0a0a0a" }}>{tenant.name}</strong>
          {" "}· merchant_id: <code>{tenant.slug}</code>
        </p>
        <table style={{ width: "100%", marginTop: 16, borderCollapse: "collapse" }}>
          <tbody>
            <Row label="Order" value={order.orderId} />
            <Row label="Session" value={sessionId} />
            <Row label="Transaction" value={txId || "—"} />
            <Row label="Amount" value={displayAmount} />
          </tbody>
        </table>
      </div>
    </>
  );
}

// Shown when a return cannot be matched to an order your platform created for
// this tenant. Neutral on purpose: it is NOT "payment failed" (the buyer may
// well have paid; the webhook settles that) and it offers no "pay again".
function NotMatched({ tenantId, tenantName }: { tenantId: string; tenantName: string }) {
  return (
    <div className="card">
      <h1 style={{ marginTop: 0 }}>We couldn&apos;t match this payment to an order</h1>
      <p className="muted">
        This return does not belong to an order created for {tenantName}. If the
        buyer paid, the payment is safe and the webhook will report it. They do
        not need to pay again.
      </p>
      <Link href={`/tenants/${tenantId}`} className="btn">
        ← Back to {tenantName}
      </Link>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <tr style={{ borderTop: "1px solid #f0f0f3" }}>
      <td style={{ padding: "8px 0", color: "#6b6b70", fontSize: 13, width: 180 }}>{label}</td>
      <td style={{ padding: "8px 0", fontFamily: 'ui-monospace, "SF Mono", monospace', fontSize: 13 }}>
        {value}
      </td>
    </tr>
  );
}
