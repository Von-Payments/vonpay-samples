import { NextRequest, NextResponse } from "next/server";
import { VonPayCheckout } from "@vonpay/checkout-node";
import { assertMayActFor, NotAllowedForTenantError, signedInUser } from "@/lib/access";
import { appUrl } from "@/lib/app-url";
import { isHostedCheckoutUrl } from "@/lib/checkout-url";
import { getTenant, getTenantCredentials } from "@/lib/tenants";
import { getCustomer } from "@/lib/customers";
import { getOrderById, getOrderBySession, hasRoomForOrder, saveOrder } from "@/lib/orders";

// The shape the tenant page mints: `ord_` + a random (v4) UUID. Anything else
// is refused rather than used as a key, so a missing or free-form value can
// never silently collide with another order's session.
const ORDER_ID_PATTERN =
  /^ord_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * POST /api/charge — create a checkout session for a specific tenant.
 *
 * The platform's UI form posts:
 *   tenantId       — internal tenant ID (resolves to the merchant's API key)
 *   orderId        — the order this charge is for, minted once when the
 *                    form was rendered (`ord_<uuid>`); keys idempotency
 *   customerId     — your CRM's customer ID (becomes buyerId in Von Payments)
 *
 * ⛔ The form does NOT post an amount, and this route reads none. Everything a
 * browser sends can be edited — a hidden field is one right-click away — so a
 * price taken from the form lets anyone pay $0.01 for a $1,499 invoice. The
 * amount, currency and buyer email come from the customer record on the SERVER
 * (`getCustomer`). The browser cannot influence the amount at all; it only
 * picks which customer.
 *
 * ⚠️ Auth: proxy.ts guards this route with ADMIN_TOKEN, and in production
 * refuses every request until ADMIN_TOKEN is set: without it, anyone who can
 * reach this route can start a checkout on any tenant's API key. Replace it
 * with your platform's own sign-in.
 *
 * ⛔ Signed in is not enough: the signed-in user must be allowed to act for
 * `tenantId`, or one tenant's staff could start checkouts on another tenant's
 * key. `assertMayActFor` (lib/access.ts) refuses unless your table says yes.
 *
 * The handler:
 *   1. Checks that the signed-in user may act for the tenant (403 if not)
 *   2. Resolves the tenant and the customer, and looks up the tenant's vp_sk
 *   3. Builds a tenant-scoped successUrl
 *   4. Calls vonpay.sessions.create() with an Idempotency-Key
 *   5. 303-redirects to the returned checkoutUrl, only when it is the hosted
 *      checkout (https://checkout.vonpay.com, no user name or password)
 */
export async function POST(req: NextRequest) {
  const formData = await req.formData();
  const tenantId = String(formData.get("tenantId") ?? "");
  const orderId = String(formData.get("orderId") ?? "");
  const customerId = String(formData.get("customerId") ?? "");

  // First: may this user act for this tenant? Asked before the tenant is
  // looked up, so a refused user learns nothing about which tenants exist.
  try {
    assertMayActFor(signedInUser(req.headers.get("authorization")), tenantId);
  } catch (err) {
    if (!(err instanceof NotAllowedForTenantError)) throw err;
    return NextResponse.json({ error: "not_allowed_for_tenant" }, { status: 403 });
  }

  const tenant = getTenant(tenantId);
  if (!tenant) {
    return NextResponse.json({ error: "unknown_tenant" }, { status: 400 });
  }
  // Price, currency and email come from YOUR record, looked up on the server —
  // never from the form. Keyed on the tenant too, so a customer id belonging to
  // one tenant cannot be charged under another.
  const customer = getCustomer(tenant.id, customerId);
  if (!customer) {
    return NextResponse.json({ error: "unknown_customer" }, { status: 400 });
  }
  if (!ORDER_ID_PATTERN.test(orderId)) {
    return NextResponse.json({ error: "invalid_order_id" }, { status: 400 });
  }

  let credentials;
  try {
    credentials = getTenantCredentials(tenantId);
  } catch (err) {
    console.error("Tenant credential lookup failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "tenant_credentials_missing" }, { status: 500 });
  }

  // A repeat of an order already stored needs no room (the key below returns its
  // session again), so it is never refused for room.
  if (!hasRoomForOrder(tenantId) && getOrderById(tenantId, orderId) === undefined) {
    return NextResponse.json({ error: "too_many_orders" }, { status: 503 });
  }

  const baseUrl = appUrl();
  const vonpay = new VonPayCheckout({
    apiKey: credentials.vpSk,
    // Pin the API version. The platform's adapter contract changes
    // when this changes — leave it explicit, don't track latest.
    apiVersion: "2026-04-14",
    // Shorter than the SDK's defaults (30 s a try, 2 retries): this client only
    // creates sessions. ⛔ Do not shorten a client that captures or voids: a
    // timeout there leaves a result nobody knows.
    timeout: 10_000,
    maxRetries: 1,
  });

  // Idempotency-Key — every connector should send one. Key it on the ORDER:
  // a double-click or a retried POST of the same form carries the same
  // orderId, so the server returns the one session it already created; two
  // separate purchases carry two ids and can never be merged, even for the
  // same customer, the same amount and the same minute. Do NOT mint the id
  // here: a fresh id per request would make every retry a new session.
  //
  // ⚠️ This sample mints the id when the page renders, because it has no
  // order table. In production, create the order row first and use its id.
  const idempotencyKey = `${tenantId}:${orderId}`;

  try {
    const session = await vonpay.sessions.create(
      {
        amount: customer.chargeAmount,
        currency: customer.currency,
        successUrl: `${baseUrl}/tenants/${tenantId}/confirm`,
        cancelUrl: `${baseUrl}/tenants/${tenantId}`,
        buyerId: customer.id,
        buyerEmail: customer.email,
        lineItems: [
          {
            name: "Acme CRM charge",
            quantity: 1,
            unitAmount: customer.chargeAmount,
          },
        ],
      },
      {
        // SDK passes this through as Idempotency-Key on the wire.
        idempotencyKey,
      },
    );

    // ⛔ The same order id always returns the same session (the key above), so
    // a repeat can name a session this server already recorded. Keep the FIRST
    // record: it says what that session charges. A repeat of the same order
    // for the same customer is a double click and goes on to the same session.
    // The same order id for a DIFFERENT customer is refused: overwriting the
    // record would make the confirm page and the webhook check the session
    // against the wrong customer and amount.
    const existing = getOrderBySession(session.id);
    if (existing !== undefined) {
      if (existing.tenantId !== tenantId || existing.orderId !== orderId || existing.customerId !== customer.id) {
        console.error(`Order id ${orderId} reused for another customer of tenant ${tenantId}; refused.`);
        return NextResponse.json({ error: "order_id_reused" }, { status: 409 });
      }
      // ⛔ The buyer is sent only to the hosted checkout: any other address is refused, never followed.
      if (!isHostedCheckoutUrl(session.checkoutUrl)) return refuseCheckoutUrl(tenantId);
      return NextResponse.redirect(session.checkoutUrl, 303);
    }

    // ⛔ Checked BEFORE the order is recorded: a session whose checkout address
    // is not the hosted checkout is never stored and never followed.
    if (!isHostedCheckoutUrl(session.checkoutUrl)) return refuseCheckoutUrl(tenantId);

    // Remember which tenant and order this session pays for, on YOUR server.
    // The confirm page looks the order up from this record, never from the URL.
    saveOrder(session.id, {
      tenantId,
      orderId,
      customerId: customer.id,
      amount: customer.chargeAmount,
      currency: customer.currency,
      expiresAt: session.expiresAt,
    });

    // 303 See Other ensures the browser GETs the checkoutUrl after a POST.
    return NextResponse.redirect(session.checkoutUrl, 303);
  } catch (err) {
    // Log the detail server-side only. Never forward String(err) to the caller
    // — a VonPayError message can carry a request id, decline code, or key
    // prefix that should not leave the server.
    console.error(
      `Session create failed for tenant ${tenantId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return NextResponse.json(
      { error: "session_create_failed" },
      { status: 502 },
    );
  }
}

/**
 * The session's checkout address is not the hosted checkout. The buyer is not
 * sent there: the route answers 502, and logs no address (it is not ours).
 */
function refuseCheckoutUrl(tenantId: string) {
  console.error(`Session for tenant ${tenantId} has a checkout address that is not the hosted checkout; refused.`);
  return NextResponse.json({ error: "session_create_failed" }, { status: 502 });
}
