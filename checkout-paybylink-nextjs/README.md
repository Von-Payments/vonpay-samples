# Von Payments Checkout - Pay-by-Link (Next.js sample)

Reference integration for the **pay-by-link** pattern: a merchant operator creates a hosted-checkout session from a dashboard form, shares the resulting `checkoutUrl` as a link or QR code, and watches the status update when the webhook arrives. Same `sessions.create()` surface as the cart → redirect flow, different UX: no cart, no per-buyer client code - the merchant is the one creating the session.

- **Stack:** Next.js 16 App Router, React 19, TypeScript strict (Node.js 20.9 or later)
- **Von Payments SDK:** `@vonpay/checkout-node` 4.x (`^4.17.0`)
- **What it demonstrates:** session creation for asynchronous payment, QR-code rendering, webhook-driven status updates, client-side polling of link status, server-side return confirmation, security headers (CSP / HSTS / X-Frame-Options)

## 5-minute setup

### 1. Get test keys

Sign up at [app.vonpay.com](https://app.vonpay.com), complete OTP, then `/dashboard/developers` → **Create sandbox**. Copy the three values from the banner (they're only shown once):

- `vp_sk_test_...` - secret API key
- `vp_pk_test_...` - publishable key (not used in this sample)

### 2. Install and configure

```bash
cp .env.example .env.local
# edit .env.local with the keys from step 1

npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) - the root redirects to `/links`. Fill in the form, click **Create pay link**, share the URL or QR. When the buyer completes payment, `/api/webhooks` receives `charge.succeeded` and flips the link's status to `paid`. The detail page polls every 5 seconds, so the badge updates without a manual refresh, including after a refund or a second payment.

> **Dev-mode caveat:** the in-memory store in `lib/storage.ts` resets on every Next.js dev-server hot-reload (any file save). Create a link, then avoid editing files until you're done testing, or swap in a persistent store.

### 3. Register the webhook

Webhooks arrive at `/api/webhooks`. For local dev, tunnel your port and point the webhook URL at the tunnel:

```bash
# In another terminal
ngrok http 3000
# Register https://<id>.ngrok.io/api/webhooks in /dashboard/developers/webhooks
```

Subscribe the endpoint to `charge.succeeded`, `charge.failed` and `charge.refunded`. Without `charge.refunded`, a refunded link keeps saying `paid`.

Without a webhook registered, the status stays `pending` - the return page at `/confirm` still confirms the payment with an authenticated session read, but the dashboard won't know the session completed.

## How it works

```
app/page.tsx                       - redirects to /links
app/links/page.tsx                 - dashboard (client): form + table of created links
app/links/link-status.tsx          - status badge + refund and review notes (dashboard and detail)
app/links/[id]/page.tsx            - detail (server): URL, QR SVG, status poller, metadata
app/links/[id]/status-poller.tsx   - client component: polls /api/links/[id] every 5s
app/confirm/page.tsx               - server-side return confirmation (confirmReturn)
app/api/links/route.ts             - POST create / GET list
app/api/links/[id]/route.ts        - GET single link
app/api/webhooks/route.ts          - HMAC webhook verification, dedupe on event id, status update
lib/storage.ts                     - in-memory link store (dev-only; swap for DB in prod)
proxy.ts                           - sign-in for the dashboard and /api/links (ADMIN_TOKEN) + the per-request Content Security Policy (lib/csp.ts)
next.config.ts                     - HSTS / X-Frame-Options / Referrer-Policy headers
```

The `sessions.create()` call is the same one the cart → redirect sample makes - the difference is that here the merchant operator creates the session ahead of time (no buyer cart) and surfaces the URL out-of-band (email, SMS, QR). The create call sends an idempotency key derived from the link's own id, so a retry for the same link returns the same session instead of creating a second one. `cancelUrl` points back at the link detail page so a buyer who bails can resume from the same link.

**A paid return can still need a second look.** From SDK 4.7.0, `confirmReturn()` answers `paid: false` with `reason: "refunded"` when nothing is left of the payment: the buyer paid and the money went back, so this page says so and offers no "pay again". A second payment on the session, or refund totals that were not sent (normal for a few moments after a payment), stay `paid: true` with `needsReview: true` and a `reviewReason`: this page says the payment was received and is being checked. Hold the fulfilment and look first.

**The return page matches the payment to YOUR link before showing success.** `confirmReturn()` tells you whether *a* session of your account was paid - any session. On its own, a success link copied from another paid link (a cheap one, say) would show "Payment successful" here. A pay link is opened from an email or a QR code, so there is no browser cookie to check; instead `/confirm` looks the session up in your own link records (`lib/storage.ts`) and shows a payment only when the link exists and was paid its amount and currency. Anything else gets a neutral "we couldn't match this payment" page - not "payment failed", and no "pay again".

- **The SDK can do this check for you.** This sample passes the link record's amount and currency to `confirmReturn()` as `expectedAmount` + `expectedCurrency` (SDK 4.0.0+); a session for a different amount or currency comes back as not paid (`reason: "amount_mismatch"`) and gets the "couldn't match" page. Keep the link record either way: it is where the expected values come from.

Webhooks carry an `x-vonpay-signature` header of the form `t=<unix-seconds>,v1=<hex>` (the timestamp is inside the header - there is no separate timestamp header). `vonpay.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret)` verifies the HMAC, checks the timestamp is within the freshness window (≤5 min old, ≤30 sec future), and returns a parsed `WebhookEvent` discriminated union. The secret is your **per-endpoint signing secret** (`whsec_…`, set as `VON_PAY_WEBHOOK_SECRET`) - not your API key. **Check `event.test_event` first.** A delivery from **Send test event** is signed like a real one and can carry a real session's ids, so when it is `true` the handler returns 2xx and does nothing else (the field is typed from SDK 2.7.0; this sample's `^4.17.0` covers it). This sample listens for `charge.succeeded`, `charge.failed`, `charge.refunded` and `charge.late_payment_kept` to update the link's status (see [Link states](#link-states)). **Each event is handled once:** the handler claims the event `id` (`vp_evt_*`) before it acts. A redelivery or a manual resend of an event already handled is acknowledged and skipped; one that arrives while the same event is still being handled answers `503`, so it is retried. If the handler fails, it gives the claim back and answers `500`, so the retry runs it for real. A link moves to `paid` only from `pending` or `failed`, so two events about one payment cannot pay it twice. The handler also refuses every delivery (500, so it is retried later) while `VON_PAY_WEBHOOK_SECRET` is empty or still the `.env.example` placeholder. ⚠️ **Not `session.succeeded`** - it can be subscribed, but it is sent only for a payment on the checkout page Von Payments hosts, and `charge.succeeded` is sent for that payment too. `charge.*` covers every payment path, so the link's status follows `charge.*` only.

## Link states

| Status | What it means | What moves a link there |
|---|---|---|
| `pending` | Nobody has paid | The link was created |
| `failed` | An attempt failed, and the buyer can try again | `charge.failed` on a pending link |
| `paid` | One payment went through | `charge.succeeded`. A partial refund keeps `paid` and records the refunded amount. A paid link stays `paid`: another payment seen later flags it "needs review" (below) |
| `refunded` | That one payment was refunded in full | `charge.refunded` for that payment, once the total refunded reaches the payment's amount |
| `needs_review` | Nobody had paid the link, and the events do not add up to one payment as priced. A person reads the note and checks before acting | On a link not yet paid: a payment for a different amount or currency than the link asks for, a payment whose amount nobody can tell, a late payment that was kept, or a refund with no transaction id |

**A paid link stays paid.** When another payment shows up for a link that is already `paid` (or `refunded`), the payment that paid it still stands, so the status does not change. The link is flagged instead (`needsReview: true`), the other payment is listed under it (`otherPayments`), and the list and detail pages show "Needs review" beside the status. That covers a second payment, one for a different amount or currency, one whose amount nobody can tell, a late payment that was kept, a refund of a payment this link does not hold, and a refund of an unknown amount. Check it by hand before you refund anything: the buyer may have paid twice. A late payment that was kept is the exception: it is never refunded (below).

- **A payment is never undone by a failure.** A `charge.failed` that arrives late (a declined first attempt, say) never changes a `paid`, `refunded` or `needs_review` link.
- **A success is checked against the link's price.** `charge.succeeded` carries `amount` and `currency`. If either differs from the link, a link not yet paid goes to `needs_review`, not `paid`. An event that leaves one out is checked against the session, read from the API; if neither says what was paid, the link goes to `needs_review` too. On a link already paid, either case is flagged instead, and the link stays paid.
- **A second success is compared by transaction id.** The same id is the same payment reported again, and nothing changes. A different id is a second payment: the link stays `paid`, keeps both ids and is flagged for a person. Compare `vp_tx_id`. `transaction_id` is the fallback, because two events for one payment can carry different values in it.
- **A refund is matched to a payment, not to the link.** A checkout session takes one payment. If a second one is captured anyway (a form left open in another tab, say), the payment system can refund it automatically, and you see a refund you did not issue. Its `reason` does not identify it; its transaction id does. The first payment still stands, so the link stays `paid`, is flagged for a person, and never goes to `refunded`. Do not charge the buyer again.
- **Full or partial comes from the totals.** Compare `amount_refunded_total` with `original_charge_amount`. Do not read `amount` or `is_partial`: on a second partial refund, they differ between payment connections. If `amount_refunded_total` is `null`, the sample adds up `refund_amount`. If both are `null`, the link is flagged for a person and its status does not change.
- **A late payment refunded automatically changes nothing.** A `charge.succeeded` or `charge.refunded` with `late_payment_auto_refunded: true` is a payment that arrived after the checkout was closed as not paid, and Von Payments gave the money back by itself. The link is not marked paid, refunded or `needs_review` on it.
- **A late payment that was kept goes to a person.** `charge.late_payment_kept` is late money that you kept: its automatic give-back failed, and Von Payments recorded your decision to keep it. No money moves on it. A link still `pending` or `failed` goes to `needs_review` and records the event's `payment_intent_id`: a person records the money as kept against that payment and fulfils the order. Do not refund it; if you did not mean to keep it, contact Von Payments. On a link another payment already paid, the link stays `paid` and is flagged for a person, with the same rule: record it against its payment, do not refund it.
- **`abandoned_payment_reversed` changes nothing here.** That refund or released hold is for an attempt that was already closed, and you never got its `charge.succeeded`.

This sample has no button to close a review. Give your staff one in your own system.

## Security notes

- **The dashboard and `/api/links` need a password.** `proxy.ts` puts them behind HTTP Basic auth: set `ADMIN_TOKEN` to a long random value (for example `openssl rand -hex 32`); the browser asks once, and any user name works. A token shorter than 32 characters is refused: every signed-in path answers `403` until it is longer. After 10 wrong passwords from one address in 15 minutes, that address gets `429` until the 15 minutes end. The address is the first one in `X-Forwarded-For`: deploy behind a proxy that sets that header itself (Vercel does), or the caller can choose it. Off Vercel, set your own proxy or load balancer to overwrite `X-Forwarded-For` with the caller's address, not add to it: an added address comes after the one the caller sent, and a caller who sends a new address with each try is never locked out. In production (`NODE_ENV=production`, which `next start` and production hosts set) the dashboard and `/api/links` answer `403` until `ADMIN_TOKEN` is set, so a missing setting never leaves them open. Under `npm run dev` with no `ADMIN_TOKEN` they stay open for local testing. These routes create sessions with your API key and show every link's `checkoutUrl`. The buyer's pages (`/confirm`) and `/api/webhooks` stay open (`/confirm` is not tied to one browser, on purpose: a pay link is opened by someone other than the person who made it, so anyone holding the return link sees that link's amount and status, nothing more); every other path needs the password, including any page or route you add later (to open a new buyer-facing path, add it to `BUYER_PATH` in `proxy.ts`). A request that changes something (a `POST` to `/api/links`) must also come from this site's own pages, so another web site cannot use a signed-in browser to create links. Replace this with your own sign-in before handing it to real merchants.
- **A link asks only for an amount the shop allows.** `POST /api/links` takes a currency only when the SDK knows its number of decimals (`minorUnitDigits`) and it is listed in `MAX_LINK_AMOUNT` (`app/api/links/route.ts`), which caps one link per currency. Set your own currencies and figures there.
- **Buyers are sent only to the hosted checkout.** The link page shows a link and a QR code only for an `https://checkout.vonpay.com/…` address. This sample does not read `VON_PAY_BASE_URL`: its SDK client always talks to `checkout.vonpay.com`, so the check accepts only that host. If you point the client at another address, change `HOSTED_CHECKOUT_HOST` in `lib/checkout-url.ts` to match.
- **Always use raw body for webhook verification.** Next.js route handlers give you `req.text()` - use it directly, don't `JSON.parse()` first.
- **Pin the SDK.** `"latest"` drifts silently; this sample pins the major (`^4.17.0`) and commits a lockfile.
- **Rate-limit `/confirm` before you deploy.** It is public, and it reads the session from the API with your key. `lib/confirm-cache.ts` lets views of one session share one read for 5 seconds; it is not a rate limit. Behind a proxy or load balancer, take the caller's address from the header your own proxy sets, never from one the caller can send: otherwise one caller looks like many, or every buyer looks like one.
- **In-memory storage is dev-only.** `lib/storage.ts` uses a `Map` that resets on server restart. It holds at most 10,000 links: at the cap `POST /api/links` first frees unpaid links whose session expired more than 5 days ago (a payment can still complete for up to 24 hours after a session's time limit, and its webhook is then retried for about 79 hours), never a paid one, then answers `503`. The cap protects memory; it is not a rate limit. It also keeps the newest 10,000 processed webhook event ids. In production, persist to Postgres / SQLite / Redis and scope link rows to the authenticated merchant operator.
- **Two different secrets.** The webhook signing secret (`whsec_…`, set as `VON_PAY_WEBHOOK_SECRET`) signs webhooks. The API key (`vp_sk_*`) authenticates API calls and is what confirms a return. A per-merchant session signing secret (`ss_*`) is not used: it cannot verify the return redirect. Never swap them.
- **Security headers.** `proxy.ts` sets a Content Security Policy with a new nonce on every page (`lib/csp.ts`), the form the [Next.js guide](https://nextjs.org/docs/app/guides/content-security-policy) gives for a strict policy. A fixed `script-src 'self'` would block the small inline scripts the App Router writes into each page, and the page's buttons and forms would never run. The nonce is 16 random bytes. The policy names no outside host but the hosted checkout, in `form-action` (a form post here can be answered with a redirect to it): the browser talks only to this site, and your server calls the Von Payments API. `next.config.ts` sets HSTS, X-Frame-Options, Referrer-Policy and the other fixed headers. Remove them only if you have a deliberate reason.
- **Link URLs are bearer tokens.** Anyone with a `checkoutUrl` can complete the payment on that session. Treat them like one-time tokens: use TLS everywhere, expire them server-side, and don't email them through unencrypted channels.

## Deploying

1. Set `VON_PAY_SECRET_KEY`, `VON_PAY_WEBHOOK_SECRET`, `ADMIN_TOKEN` and `APP_URL` as environment variables in your host (Vercel, Fly.io, AWS, etc.). Without `ADMIN_TOKEN` (or with one under 32 characters) the dashboard and `/api/links` answer `403`.
2. Set `APP_URL` to the production URL of the deployed app - `/confirm` checks that the return landed on the exact `successUrl` the session was created with. Only server code reads it. (Earlier versions of this sample called it `NEXT_PUBLIC_BASE_URL`; the app now stops with a message naming the new setting if only the old one is set.)
3. Register the webhook at your production `/api/webhooks` URL in `/dashboard/developers/webhooks`. Verify signatures fire correctly via the "Send test event" button in the dashboard.
4. **Replace `lib/storage.ts` with a real database** before handing this to real merchants.

## Who this sample is for

A merchant operator who wants to share a checkout link out-of-band (email, SMS, QR code) - invoices, deposits, ad-hoc payment requests. Same `sessions.create()` API as the cart-redirect sample, different distribution shape.

If you're instead building a **platform / CRM connector** integrating Von Payments inside another product, start at the [Platforms integration spec](https://docs.vonpay.com/platforms) and the [Platform Integrator Sandbox guide](https://docs.vonpay.com/guides/platform-sandbox).

## Related

- [Quickstart](https://docs.vonpay.com/quickstart)
- [Node SDK reference](https://docs.vonpay.com/sdks/node-sdk)
- [Webhook verification guide](https://docs.vonpay.com/integration/webhook-verification)
- [Sandbox guide](https://docs.vonpay.com/guides/sandbox)
- [Platforms integration spec](https://docs.vonpay.com/platforms) - for CRM/cart connector authors
- [Platform Integrator Sandbox](https://docs.vonpay.com/guides/platform-sandbox) - for ISV dev teams
- [`checkout-nextjs`](../checkout-nextjs) - cart → redirect pattern (Shopify-style checkout button)
