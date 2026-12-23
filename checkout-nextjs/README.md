# Von Payments Checkout - Next.js sample

End-to-end reference integration for the **cart → redirect** pattern (Shopify-style hosted checkout). A merchant server creates a session, redirects the buyer to `checkout.vonpay.com`, and confirms the outcome server-side on return and from an HMAC-signed webhook when the session resolves.

- **Stack:** Next.js 16 App Router, React 19, TypeScript strict (Node.js 20.9 or later)
- **Von Payments SDK:** `@vonpay/checkout-node` 4.x (`^4.17.0`)
- **What it demonstrates:** session creation with an idempotency key, server-side return confirmation, HMAC webhook verification, security headers (CSP / HSTS / X-Frame-Options)

## 5-minute setup

### 1. Get test keys

Sign up at [app.vonpay.com](https://app.vonpay.com), complete OTP, then `/dashboard/developers` → **Create sandbox**. Copy the values you need from the banner (they're only shown once):

- `vp_sk_test_...` - secret API key
- `vp_pk_test_...` - publishable key (not used in this sample)

Then register a webhook endpoint at `/dashboard/developers/webhooks` to get its signing secret (`whsec_...`, shown once).

You do not need a session signing secret (`ss_...`) for this sample. The return redirect is signed with a platform-wide secret no merchant holds, so the sample confirms the payment with your API key instead (see below).

### 2. Install and configure

```bash
cp .env.example .env.local
# edit .env.local with the keys from step 1

npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000), click **Pay $25.00**, complete checkout at `checkout.vonpay.com`, watch `/confirm` confirm the payment with an authenticated session read.

### 3. Watch the webhook

Webhooks arrive at `/api/webhooks`. For local dev, tunnel your port and point the webhook URL at the tunnel:

```bash
# In another terminal
ngrok http 3000
# Copy the https://<id>.ngrok.io/api/webhooks URL
# Register it in /dashboard/developers/webhooks
```

Or use [webhook.site](https://webhook.site) to inspect deliveries without local tunneling.

## How it works

```
app/page.tsx                   - "Pay $25.00" button (client)
app/api/checkout/route.ts      - POST → vonpay.sessions.create(), returns checkoutUrl
app/confirm/page.tsx           - Server-side return confirmation (confirmReturn), matched to your order
lib/orders.ts                  - in-memory order records keyed by session id (use your database)
app/api/webhooks/route.ts      - HMAC-signed webhook verification
proxy.ts                       - Content Security Policy with a per-request nonce (lib/csp.ts)
next.config.ts                 - HSTS / X-Frame-Options / Referrer-Policy headers
```

The `sessions.create()` call receives a fully-typed request plus an idempotency key derived from the order id (a retry that reuses the same order id returns the same session. This sample creates its order id per request, so in your code create the order first and reuse its id - otherwise a double-click or refresh still makes a second session), and returns an `{id, checkoutUrl, expiresAt}` response. The buyer is redirected to `checkoutUrl`; After payment, the buyer is redirected back to `successUrl` with a signed query string. ⚠️ This sample does **not** verify that signature, deliberately: returns are signed with a platform-wide secret no merchant holds, so a per-merchant `ss_*` can only ever fail the check. ``sessions.confirmReturn()`` instead re-reads the session from the API using your own secret key - an authenticated answer to “did this buyer pay”, which the signature never was.

**A paid return can still need a second look.** From SDK 4.7.0, `confirmReturn()` answers `paid: false` with `reason: "refunded"` when nothing is left of the payment: the buyer paid and the money went back, so this page says so and offers no "pay again". A second payment on the session, or refund totals that were not sent (normal for a few moments after a payment), stay `paid: true` with `needsReview: true` and a `reviewReason`: this page says the payment was received and is being checked. Hold the fulfilment and look first.

**Match the return to YOUR order before showing success.** `confirmReturn()` tells you whether *a* session of your account was paid - any session. On its own, a success link copied from another paid order of your shop (a cheap one, say) would show "Payment successful" for this one. So `/api/checkout` records which order each session is for, on the server (`lib/orders.ts`, in memory here; use your database), and sets an HttpOnly cookie holding a random reference that only the server maps to that session (not the session id itself, which is in the return URL for anyone to read). `/confirm` shows a payment only when the returned session is the one this browser started, has an order record, and was paid the order's amount and currency. Anything else gets a neutral "we couldn't match this payment" page - not "payment failed", and no "pay again". This follows the usual practice for hosted checkouts: look your order up by the returned session id in your own records, never trust the URL alone, and fulfil from the webhook.

- **One checkout per browser at a time.** The cookie holds the latest session this browser started. If a buyer opens two checkouts in two tabs and pays the first, its return gets the "couldn't match" page: the payment is still safe and the webhook still fulfils it. A real shop ties the return to the buyer's account or cart, or keeps every open session for the browser.
- **The SDK can do this check for you.** This sample reads the session id from the cookie and the order record from your server, then passes them to `confirmReturn()` as `expectedSessionId` and `expectedAmount` + `expectedCurrency` (SDK 4.0.0+). A return that names another session, or a session for a different amount or currency, comes back as not paid (`reason: "session_mismatch"` / `"amount_mismatch"`) and gets the "couldn't match" page. Keep the order record either way: it is where the expected values come from.

Webhooks carry an `x-vonpay-signature` header of the form `t=<unix-seconds>,v1=<hex>` (the timestamp is inside the header - there is no separate timestamp header). `vonpay.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret)` verifies the HMAC, checks the timestamp is within the freshness window (≤5 min old, ≤30 sec future), and returns a parsed `WebhookEvent` discriminated union. The secret is your **per-endpoint signing secret** (`whsec_…`, set as `VON_PAY_WEBHOOK_SECRET`) - not your API key.

**Check `event.test_event` first.** A delivery from **Send test event** is signed like a real one and can carry a real session's ids, so when it is `true` the handler returns 2xx and does nothing else (the field is typed from SDK 2.7.0; this sample's `^4.17.0` covers it).

## Security notes

- **Always use raw body for webhook verification.** The webhook route reads the body as text, capped at 1 MB (larger answers `413` before it is read into memory), and passes it to `constructEvent` directly - don't `JSON.parse()` first.
- **The webhook handler is the one place that marks an order paid.** It claims the event id before it acts: a redelivery of an event already handled answers `200` and does nothing, and one that arrives while the same event is still being handled answers `503`, so it is retried. It finds the order by `session_id` and compares `amount` and `currency` with the order before it marks it paid (a mismatch is held for a person). An event that leaves `amount` or `currency` out is checked against the session, read from the API; if neither says what was paid, the order is held for a person. The order moves to paid once (`claimPaid`), and only the delivery that moved it fulfils it, so a second event about the same payment never fulfils twice. A `charge.late_payment_kept` (late money you kept: its automatic give-back failed, and Von Payments recorded your decision to keep it) holds an unpaid order for a person, who records the money as kept against `payment_intent_id` and fulfils the order. Do not refund it; if you did not mean to keep it, contact Von Payments. A `charge.succeeded` with `late_payment_auto_refunded: true` is never fulfilled and leaves the order as it is: it is a late payment that was refunded in full automatically, so the buyer has the money back. A late `charge.failed` never undoes a payment. If the handler throws, it gives the claim back and answers `500`, so the retry runs it again. Keep orders and processed event ids in your database: this sample keeps them in memory, and keeps only the newest 10,000 processed event ids.
- **Rate-limit `/api/checkout` before you deploy.** Every call creates a session on your key, and this sample has no rate limit or bot protection. Its in-memory order map refuses new checkouts (`503`) at 10,000 entries: it first frees unpaid orders whose session expired more than 5 days ago (a payment can still complete for up to 24 hours after a session's time limit, and its webhook is then retried for about 79 hours), and never a paid one. The cap protects memory; it is not a rate limit. Behind a proxy or load balancer, take the caller's address from the header your own proxy sets, never from one the caller can send: otherwise one caller looks like many, or every buyer looks like one.
- **Pin the SDK.** `"latest"` drifts silently; this sample pins the major (`^4.17.0`) and commits a lockfile.
- **Two different secrets.** The webhook signing secret (`whsec_…`, set as `VON_PAY_WEBHOOK_SECRET`) signs webhooks. The API key (`vp_sk_*`) authenticates API calls and is what confirms a return. A per-merchant session signing secret (`ss_*`) is not used: it cannot verify the return redirect. Never swap them.
- **The buyer goes only to the hosted checkout.** The "Pay" button follows a checkout URL only when it is `https://checkout.vonpay.com/…`; any other address in the answer is refused. This sample does not read `VON_PAY_BASE_URL`: its SDK client always talks to `checkout.vonpay.com`, so the check accepts only that host. If you point the client at another address, change `HOSTED_CHECKOUT_HOST` in `lib/checkout-url.ts` to match.
- **Security headers.** `proxy.ts` sets a Content Security Policy with a new nonce on every page (`lib/csp.ts`), the form the [Next.js guide](https://nextjs.org/docs/app/guides/content-security-policy) gives for a strict policy. A fixed `script-src 'self'` would block the small inline scripts the App Router writes into each page, and the page's buttons and forms would never run. The nonce is 16 random bytes. The policy names no outside host but the hosted checkout, in `form-action` (a form post here can be answered with a redirect to it): the browser talks only to this site, and your server calls the Von Payments API. `next.config.ts` sets HSTS, X-Frame-Options, Referrer-Policy and the other fixed headers. Remove them only if you have a deliberate reason.

## Deploying

1. Set `VON_PAY_SECRET_KEY`, `VON_PAY_WEBHOOK_SECRET`, and `APP_URL` as environment variables in your host (Vercel, Fly.io, AWS, etc.).
2. Set `APP_URL` to the production URL of the deployed app - `/confirm` checks that the return landed on the exact `successUrl` the session was created with. Only server code reads it. (Earlier versions of this sample called it `NEXT_PUBLIC_BASE_URL`; the app now stops with a message naming the new setting if only the old one is set.)
3. Register the webhook at your production `/api/webhooks` URL in `/dashboard/developers/webhooks`. Verify signatures fire correctly via the "Send test event" button in the dashboard.

## Who this sample is for

A merchant or developer integrating Von Payments into a single-product checkout (cart → redirect). If you're instead building a **platform / CRM connector** that integrates Von Payments inside another product (a CRM, ISV cart platform, or similar), start at the [Platforms integration spec](https://docs.vonpay.com/platforms) and the [Platform Integrator Sandbox guide](https://docs.vonpay.com/guides/platform-sandbox) - the API surface and sandbox provisioning are the same as this sample exercises, but the deployment shape is different.

## Related

- [Quickstart](https://docs.vonpay.com/quickstart)
- [Node SDK reference](https://docs.vonpay.com/sdks/node-sdk)
- [Webhook verification guide](https://docs.vonpay.com/integration/webhook-verification)
- [Sandbox guide](https://docs.vonpay.com/guides/sandbox)
- [Platforms integration spec](https://docs.vonpay.com/platforms) - for CRM/cart connector authors
- [Platform Integrator Sandbox](https://docs.vonpay.com/guides/platform-sandbox) - for ISV dev teams
