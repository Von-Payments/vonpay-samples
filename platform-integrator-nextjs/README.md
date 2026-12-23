# Von Payments Checkout - platform integrator sample (Next.js)

Multi-tenant reference integration for platforms (CRMs, subscription engines, ISVs) that resell Von Payments to their own merchants. Demonstrates the per-tenant credential pattern: each merchant onboarded to the platform has their own Von Payments API key and webhook signing secret stored on the platform side; the platform looks up the right credentials at charge time and at webhook time.

- **Stack:** Next.js 16 / React 19 / TypeScript strict (Node.js 20.9 or later)
- **Von Payments SDK:** [`@vonpay/checkout-node`](https://www.npmjs.com/package/@vonpay/checkout-node) 4.x (`^4.17.0`)
- **Best for:** subscription-billing CRMs, headless commerce platforms, ISV cart products, marketplace operators - anywhere your product has many "merchants" and each wants to plug Von Payments in as their gateway

## What it demonstrates

The patterns that aren't obvious from the single-merchant samples:

| Pattern | Where |
|---|---|
| Per-tenant credential lookup | `lib/tenants.ts` → `getTenantCredentials(tenantId)` |
| Tenant-scoped session creation with `Idempotency-Key` | `app/api/charge/route.ts` |
| Tenant-scoped `Von-Pay-Version` header | `app/api/charge/route.ts` (via SDK config) |
| Tenant-scoped confirmation via each tenant's own API key | `app/tenants/[merchantId]/confirm/page.tsx` |
| **Multi-tenant webhook routing** - single endpoint, route by `merchant_id` | `app/api/webhooks/route.ts` |
| Per-tenant webhook signature verification with the tenant's `whsec_*` | `app/api/webhooks/route.ts` |
| In-memory event claims, taken before the event is handled (24 h, at most the newest 10,000 keys) | `app/api/webhooks/route.ts` (replace with a database table in production) |
| A webhook only touches the verified tenant's own orders | `app/api/webhooks/route.ts` → `orderOfTenant` |
| Sign-in for the platform pages and `/api/charge` (`ADMIN_TOKEN`) | `proxy.ts` |
| Each signed-in user acts only for the tenants your table lists (fail-closed) | `lib/access.ts` → `assertMayActFor` |
| Content Security Policy with a per-request nonce, and the fixed security headers | `proxy.ts` + `lib/csp.ts`, `next.config.ts` |
| CRM-style platform UI: tenants → customers → charge | `app/page.tsx` + `app/tenants/[merchantId]/page.tsx` |

## How the multi-tenant model works

There is no special "platform account" credential format in Von Payments today. The platform model is:

1. **Each of your platform's merchants signs up at app.vonpay.com** (or you walk them through it during onboarding) and gets their own `vp_sk_test_*` API key. (The sandbox banner also shows an `ss_test_*` session signing secret - you do not need to store it. The return redirect is signed with a platform-wide secret no merchant holds, so a per-tenant `ss_*` cannot verify it.)
2. **Each merchant registers a webhook endpoint** in their dashboard and gets a per-endpoint `whsec_*` signing secret (shown once at create time).
3. **Your platform stores both** in your DB, keyed by your internal merchant/tenant ID. Encrypt at rest.
4. **At charge time:** look up the tenant's `vp_sk`, instantiate the SDK with that key, create the session.
5. **At webhook time:** the inbound payload includes `merchant_id`. Use it to route the event back to the right tenant, then verify the signature with that tenant's `whsec_*`.

This sample simulates 3 tenants via env vars (`TENANT_A_VP_SK` / `TENANT_A_WHSEC`, and so on). Replace the env-var lookup in `lib/tenants.ts` with a real DB query in production.

## 5-minute setup

### 1. Get sandbox keys for 3 tenants

Sign up at [app.vonpay.com](https://app.vonpay.com) **3 times** with 3 different work emails (e.g. `you+tenantA@yourdomain.com` - Gmail / Office365 plus-addressing works fine). Each signup goes through OTP, then **Activate Vora Sandbox** at `/dashboard/developers`. You'll get a `vp_sk_test_*` per tenant. Register a webhook endpoint per tenant at `/dashboard/developers/webhooks` to get each tenant's `whsec_*`.

> Why three? To prove the multi-tenant routing. One signup is enough to *run* the sample, but the 3-tenant story is the whole point.

### 2. Configure + run

```bash
cp .env.example .env.local
# Edit .env.local - paste 3 pairs of TENANT_*_VP_SK + TENANT_*_WHSEC

npm install
npm run dev
```

The app's own address is `APP_URL` (default `http://localhost:3000`); set it to your https address when you deploy. Earlier versions of this sample called it `BASE_URL`: the app stops with a message naming the new setting if only the old one is set.

Open `http://localhost:3000`:

1. Click into a tenant (e.g. **Acme Vitamins**)
2. Click **Charge** on a customer row
3. The browser hits `/api/charge` with the customer id only. The route looks up Acme's keys and the customer's price on the server, and creates a session. The browser never sends an amount - anything a browser sends can be edited, so the price must come from your own records
4. You're redirected to the Von Payments hosted checkout. The route follows the session's checkout address only when it is `https://checkout.vonpay.com/…` with no user name or password in it; any other address is refused (`502`), never followed. This sample does not read `VON_PAY_BASE_URL`: its SDK clients always talk to `checkout.vonpay.com`, so the check accepts only that host. If you point the clients at another address, change `HOSTED_CHECKOUT_HOST` in `lib/checkout-url.ts` to match.
5. Complete with a sandbox test card: `5200 0000 0000 1203`, expiry `03/30`, CVC `100` (3-D Secure with no challenge: approves). Your sandbox runs 3-D Secure on every card payment, so only the payment provider's 3-D Secure test cards work; common numbers such as `4242 4242 4242 4242` are declined. For a challenge use `4111 1111 1118 1072`; to test a decline, give the customer a price of 2,000.12. [Test mode](https://docs.vonpay.com/reference/test-cards)
6. Return to `/tenants/tenant_a/confirm` - the page re-reads the session from the API using **Acme's** own secret key, not the other tenants'. ⚠️ It does NOT verify the return signature: that signature uses a platform-wide secret no tenant holds, so a per-tenant check could only ever fail. The per-tenant isolation here comes from the API key, which is the stronger guarantee. Before it shows anything as paid, the page also matches the return to an order YOUR platform created: `/api/charge` records which tenant, order and price each session is for (`lib/orders.ts`, in memory here; use your order table), and the confirm page requires that record, for this tenant, at the same amount and currency. Otherwise a success link copied from another paid order of the same tenant would show "Payment captured" for this one; instead it gets a neutral "we couldn't match this payment" page - not "payment failed", and no "pay again"

   - **A paid return can still need a second look.** From SDK 4.7.0, `confirmReturn()` answers `paid: false` with `reason: "refunded"` when nothing is left of the payment, and the page says so. A second payment, or refund totals that were not sent, stay `paid: true` with `needsReview: true`: hold the fulfilment and look first.
   - **The SDK can do this check for you.** This sample passes the order record's amount and currency to `confirmReturn()` as `expectedAmount` + `expectedCurrency` (SDK 4.0.0+); a session for a different amount or currency comes back as not paid (`reason: "amount_mismatch"`) and gets the "couldn't match" page. The order record (looked up by the returned session, for this tenant) stays the binding; there is no cookie to pass as `expectedSessionId`, on purpose: staff start these charges, so the browser that returns is often not the one that started it. Anyone holding the return link sees that order's id and amount, nothing more.

### 3. Test webhooks (optional)

Expose port 3000 via [`ngrok`](https://ngrok.com) and register the public URL in **each** tenant's dashboard webhook configuration. The shared `/api/webhooks` endpoint handles events for all 3 tenants - verify by completing checkouts on different tenants and watching the per-tenant log lines.

## Critical patterns

### Per-tenant credentials, not per-platform

```typescript
// lib/tenants.ts
export function getTenantCredentials(tenantId: string): TenantCredentials {
  // In production: SELECT vp_sk_encrypted, whsec_encrypted
  //                FROM merchant_tenants WHERE id = $1
  // Decrypt at request time. Never log raw secrets.
  const upper = tenantId.replace(/^tenant_/, "").toUpperCase();
  return {
    vpSk: process.env[`TENANT_${upper}_VP_SK`]!,
    webhookSecret: process.env[`TENANT_${upper}_WHSEC`]!,
  };
}
```

The platform owns the mapping from your internal `tenantId` → Von Payments credentials. Vora doesn't know your tenant model and doesn't need to.

### Idempotency-Key per order

```typescript
// app/tenants/[merchantId]/page.tsx - one id per rendered charge form
<input type="hidden" name="orderId" value={`ord_${randomUUID()}`} />

// app/api/charge/route.ts - refuse anything that is not that shape, then key on it
if (!ORDER_ID_PATTERN.test(orderId)) {
  return NextResponse.json({ error: "invalid_order_id" }, { status: 400 });
}
const idempotencyKey = `${tenantId}:${orderId}`;
const session = await vonpay.sessions.create(params, { idempotencyKey });
```

A double-click, a network blip or a middleware retry can land the same charge POST twice. Both carry the same `orderId`, so the server returns the one session it already created instead of making a second. **Send a key on every connector POST.** The SDK forwards it as the `Idempotency-Key` header. Because the order id comes from the form, the route keeps the FIRST order record for a session and refuses (`409 order_id_reused`) the same order id sent for a different customer, so a reused id can never re-point a session at another customer's amount.

Key it on the order, not on what the order looks like: two genuine purchases by the same customer, for the same amount, in the same minute are still two orders with two ids, and never merge into one session. Do not mint the id in the charge route either - a fresh id per request makes every retry a new session.

This sample has no order table, so the tenant page mints the id when it renders (the page is rendered per request, so each visit gets fresh ids). In production, create the order row first and use its id.

### Multi-tenant webhook routing + per-tenant verification

```typescript
// app/api/webhooks/route.ts
const rawBody = await readCappedBody(req);         // 1. raw body for HMAC, capped at 1 MB (413 above)
const signature = req.headers.get("x-vonpay-signature");
const peek = JSON.parse(rawBody);                  // 2. peek at merchant_id (no side effects)
const tenant = findTenantByVonPayMerchantId(peek.merchant_id);
const { webhookSecret } = getTenantCredentials(tenant.id);  // 3. fetch tenant's whsec_*
const event = vonpay.webhooks.constructEvent(rawBody, signature, webhookSecret);  // 4. VERIFY
if (event.merchant_id !== peek.merchant_id) return 400;     // the verified event names this tenant
// 5. ...now we trust the data. Update DB, fire downstream effects.
```

The signature is verified using the **tenant's** per-endpoint `whsec_*` secret (not the API key, not a platform-wide secret), so we need to know who the tenant is *before* verification. The 2-step "peek then verify" pattern is safe because JSON-parsing a string has no side effects - we only act on the data after step 4 succeeds. The body is capped at 1 MB before it is read, so an unsigned request cannot make the route buffer or parse more. If you would rather not parse an unverified body at all, give each tenant its own endpoint URL (`/api/webhooks/<tenant>`) and pick the secret from the path.

`constructEvent` takes **three** arguments - `(rawBody, signatureHeader, whsec)`. The signed timestamp lives inside the `x-vonpay-signature` header (`t=<unix>,v1=<hex>`); there is no separate timestamp header.

**Check `event.test_event` first.** A delivery from **Send test event** is signed like a real one and can carry a real session's ids, so when it is `true` the handler returns 2xx and does nothing else (the field is typed from SDK 2.7.0; this sample's `^4.17.0` covers it).

### A webhook may only touch that tenant's orders

```typescript
const order = orderOfTenant(tenant.id, event.data.session_id);
if (!order) break; // not an order this tenant created here: change nothing, still ack
```

A valid signature proves which **tenant** sent the event, not which order it may change. Each tenant registers its own endpoint and can read its own `whsec_*`, so a tenant (or anyone who obtains one tenant's secret) can sign an event that names another tenant's session id - and session ids are not secret, they travel in checkout and return URLs. So the handler looks the order up in your own records and acts only when `order.tenantId === tenant.id`, the same rule the confirm page applies. Anything else is acknowledged and ignored. A `charge.succeeded` for a different amount or currency than the order is held for review, not marked paid. An event that leaves `amount` or `currency` out is checked against the session, read with the tenant's key; if neither says what was paid, the order is held for review. A `charge.late_payment_kept` (late money the tenant kept: its automatic give-back failed, and Von Payments recorded the tenant's decision to keep it) holds an unpaid order for review: a person records the money as kept against `payment_intent_id` and fulfils the order. Do not refund it; if the tenant did not mean to keep it, the tenant contacts Von Payments. A `charge.succeeded` with `late_payment_auto_refunded: true` is not fulfilled and changes nothing: it is a late payment that was refunded in full automatically.

### Idempotent event processing

```typescript
const eventKey = `${tenant.id}:${event.id}`; // the verified tenant + vp_evt_*
const claim = claimEvent(eventKey);          // claimed BEFORE anything is done
if (claim === "handled") return NextResponse.json({ received: true, deduped: true });
if (claim === "handling") return NextResponse.json({ error: "event_in_progress" }, { status: 503 });
```

Webhook deliveries are retried on failure. The receiver must dedupe. The sample claims the event before it acts, keyed on the verified tenant plus the event `id`, in an in-memory Map; production should use a persistent store (an insert into a table with a unique key is the claim) so dedup works across instances. Claim first: "check, act, then record" lets a slow handler and a redelivery both act. A redelivery that arrives while the same event is still being handled answers `503`, so it is retried; if the handler throws, the claim is given back and the delivery answers `500`, so the retry runs it again. The order itself moves to paid once (`claimPaid` in `lib/orders.ts`), and only the delivery that moved it fulfils it, so a second event about the same payment never fulfils twice. The tenant is part of the key because a signature proves who signed an event, not that its id is genuine: a tenant could sign an event carrying another tenant's real `vp_evt_*` id, and with the id alone as the key, the other tenant's genuine delivery would then be dropped as a duplicate. The tenant is part of the key because a signature proves who signed an event, not that its id is genuine: a tenant could sign an event carrying another tenant's real `vp_evt_*` id, and with the id alone as the key, the other tenant's genuine delivery would then be dropped as a duplicate. Do not compose a key from the rest of the payload: one money movement can emit more than one event, and a payload-derived key can collapse two distinct events into one.

A tenant whose `whsec_*` is missing, still the `.env.example` value, or refused by the SDK (SDK 4.7.0 and later throw a `TypeError` for an empty, example or API-key secret) gets `500` for every delivery, not `400`: the delivery is fine and this server is not configured yet, so the sender retries and the event is not lost.

## Going to production

- **DB-backed credential storage** - replace the env-var lookup with a real query, encrypted columns, decrypt at request time. Never log raw `vp_sk_*` or `whsec_*` values.
- **Tenant offboarding** - when you offboard a merchant, mark their tenant row inactive. The webhook handler should 200-and-ignore events for offboarded tenants (don't 401, that signals a bug to Von Payments).
- **Webhook idempotency** - replace the in-memory Map with a DB table with a unique key on (tenant, event id). Across multiple instances or auto-scaling, in-memory claims miss cross-instance retries.
- **Per-tenant audit log** - every charge call + webhook event should write to a per-tenant audit log. Helps diagnose merchant disputes ("we never charged that customer") and is usually required for compliance.
- **Switch from `vp_sk_test_*` to `vp_sk_live_*`** per tenant after each merchant clears KYC + contract - see [Going Live](https://docs.vonpay.com/guides/going-live). Rotate the live `whsec_*` on a schedule per [Webhook Signing Secrets](https://docs.vonpay.com/integration/webhook-secrets).

## What this sample doesn't cover

- **Real sign-in** - `proxy.ts` puts the tenant list, the tenant pages and `/api/charge` behind HTTP Basic auth with one shared `ADMIN_TOKEN` (user name `admin`; use a long random value, e.g. `openssl rand -hex 32`). A token shorter than 32 characters is refused: those routes answer `403` until it is longer. After 10 wrong passwords from one address in 15 minutes, that address gets `429` until the 15 minutes end; the address is the first one in `X-Forwarded-For`, so deploy behind a proxy that sets that header itself (Vercel does), or the caller can choose it. Off Vercel, set your own proxy or load balancer to overwrite `X-Forwarded-For` with the caller's address, not add to it: an added address comes after the one the caller sent, and a caller who sends a new address with each try is never locked out. In production (`NODE_ENV=production`) those routes answer `403` until `ADMIN_TOKEN` is set, so a missing setting never leaves them open; under `npm run dev` with no `ADMIN_TOKEN` they stay open for local testing. The buyer's return page and `/api/webhooks` stay open; every other path needs the password, including any page or route you add later (to open a new buyer-facing path, add it to `BUYER_PATH` in `proxy.ts`). A form post must also come from this site's own pages, so another web site cannot use a signed-in browser to start checkouts. Replace it with your platform's own sign-in before deploying. Signed in is not enough: `/api/charge` and the tenant pages ask `assertMayActFor(user, tenantId)` (`lib/access.ts`) first, and it refuses (`403 not_allowed_for_tenant`) unless `TENANT_ACCESS` lists that tenant for that user. The stand-in lists one user, `admin`, for the three demo tenants; with one shared password the user name is whatever was typed, so replace `TENANT_ACCESS` with your own table and `signedInUser` with your own sign-in.
- **Per-tenant rate limiting** - your platform should rate-limit charge POSTs per tenant to prevent abuse, and the public confirm page too (it reads the session with the tenant's key; `lib/confirm-cache.ts` lets views of one session share one read for 5 seconds); not shown here. Behind a proxy or load balancer, take the caller's address from the header your own proxy sets, never from one the caller can send: otherwise one caller looks like many, or every buyer looks like one. The in-memory order store holds at most 10,000 orders per tenant. At the cap it first frees that tenant's unpaid orders whose session expired more than 5 days ago, never a paid one, then refuses its new checkouts (`503`). The cap protects memory; it is not a rate limit.
- **Outbound webhooks to your merchants** - your platform may want to forward `charge.succeeded` events to the merchant's own webhook URL (their internal CRM, fulfillment system). Not in scope of this sample. (Forward `charge.*`, not `session.*`: `session.succeeded` can be subscribed, but it is sent only for a payment on the checkout page Von Payments hosts, which also sends `charge.succeeded`, so forwarding both would fulfil a hosted-page order twice.)
- **Captures, voids, and refunds** - the SDK exposes `paymentIntents.capture`, `paymentIntents.void`, and `refunds.create` natively. A platform would call these with the tenant's `vp_sk`, the same way `/api/charge` does for sessions.

## Tested against

`@vonpay/checkout-node` 4.x - typecheck with `npm run typecheck`.
