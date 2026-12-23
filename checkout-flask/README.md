# Von Payments Checkout - Flask sample

Minimal end-to-end reference integration on Flask 3: create a session, redirect the buyer to `checkout.vonpay.com`, confirm the outcome server-side on `/success`, and verify HMAC webhooks on `/webhooks`. Python equivalent of the Express and Next.js samples.

- **Stack:** Flask 3+, Python 3.9+
- **Von Payments SDK:** [`vonpay-checkout`](https://pypi.org/project/vonpay-checkout/) 4.x (`>=4.17,<5`)
- **What it demonstrates:** session creation with an idempotency key, server-side return confirmation, HMAC webhook verification with raw-body parsing

## 5-minute setup

### 1. Get test keys

Sign up at [app.vonpay.com](https://app.vonpay.com), complete OTP, then `/dashboard/developers` → **Create sandbox**. Copy the values from the banner (only shown once):

- `vp_sk_test_...` - secret API key
- `whsec_...` - per-endpoint webhook signing secret (shown when you register a webhook endpoint)

You do not need a session signing secret (`ss_...`) for this sample. The return redirect is signed with a platform-wide secret no merchant holds, so the sample confirms the payment with your API key instead (see below).

### 2. Install and run

```bash
python -m venv .venv && source .venv/bin/activate    # or .venv\Scripts\activate on Windows
pip install -r requirements.txt

cp .env.example .env
# edit .env - paste in vp_sk_test_... and whsec_...

export VON_PAY_SECRET_KEY=vp_sk_test_...
export VON_PAY_WEBHOOK_SECRET=whsec_...
export APP_URL=http://localhost:5000   # this app's own address (was BASE_URL)

flask --app app run
```

Open [http://localhost:5000](http://localhost:5000), click **Pay**, complete checkout at `checkout.vonpay.com`, watch `/success` confirm the payment with an authenticated session read.

### 3. Watch the webhook

Webhooks arrive at `POST /webhooks`. For local dev, tunnel your port and point the webhook URL at the tunnel:

```bash
# In another terminal
ngrok http 5000
# Register https://<id>.ngrok.io/webhooks in /dashboard/developers/webhooks
```

## How it works

```
app.py           - Flask app: /, /checkout, /webhooks, /success, /health
requirements.txt - flask, httpx, vonpay-checkout (each with an upper bound)
```

The `sessions.create()` call sends an idempotency key derived from the order id (a retry that reuses the same order id returns the same session. This sample creates its order id per request, so in your code create the order first and reuse its id - otherwise a double-click or refresh still makes a second session) and returns a `CheckoutSession` dataclass with `id`, `checkout_url`, `expires_at`. The server redirects the buyer to `checkout_url`. After payment, the buyer is redirected back to `/success` with a signed query string. ⚠️ This sample does **not** verify that signature, deliberately: returns are signed with a platform-wide secret no merchant holds, so a per-merchant `ss_*` can only ever fail the check. ``sessions.confirm_return()`` instead re-reads the session from the API using your own secret key - an authenticated answer to “did this buyer pay”, which the signature never was.

**A paid return can still need a second look.** From SDK 4.7.0, `confirm_return()` answers `paid` false with `reason == "refunded"` when nothing is left of the payment: the buyer paid and the money went back, so this page says so and offers no "pay again". A second payment on the session, or refund totals that were not sent (normal for a few moments after a payment), stay `paid` true with `needs_review` true and a `review_reason`: this page says the payment was received and is being checked. Hold the fulfilment and look first.

**Match the return to YOUR order before showing success.** `confirm_return()` tells you whether *a* session of your account was paid - any session. On its own, a success link copied from another paid order of your shop (a cheap one, say) would show a success page for this one. So `/checkout` records which order each session is for, on the server (here an in-memory dict; use your database), and sets an HttpOnly cookie holding a random reference that only the server maps to that session (not the session id itself, which is in the return URL for anyone to read). `/success` shows a payment only when the returned session is the one this browser started, has an order record, and was paid the order's amount and currency. Anything else gets a neutral "we couldn't match this payment" page (HTTP 400) - not "payment failed", and no "pay again". This follows the usual practice for hosted checkouts: look your order up by the returned session id in your own records, never trust the URL alone, and fulfil from the webhook.

- **One checkout per browser at a time.** The cookie holds the latest session this browser started. If a buyer opens two checkouts in two tabs and pays the first, its return gets the "couldn't match" page: the payment is still safe and the webhook still fulfils it. A real shop ties the return to the buyer's account or cart, or keeps every open session for the browser.
- **The SDK can do this check for you.** This sample reads the session id from the cookie and the order record from your server, then passes them to `confirm_return()` as `expected_session_id` and `expected_amount` + `expected_currency` (SDK 4.0.0+). A return that names another session, or a session for a different amount or currency, comes back as not paid (`reason == "session_mismatch"` / `"amount_mismatch"`) and gets the "couldn't match" page. Keep the order record either way: it is where the expected values come from.

Webhooks carry an `x-vonpay-signature` header of the form `t=<unix-seconds>,v1=<hex>` (the timestamp is inside the header - there is no separate timestamp header). `checkout.webhooks.construct_event(raw_body, signature_header, webhook_secret)` verifies the HMAC, checks the timestamp is within the freshness window (≤5 min old, ≤30 sec future), and returns a parsed `WebhookEvent`. The secret is your **per-endpoint signing secret** (`whsec_…`, set as `VON_PAY_WEBHOOK_SECRET`) - not your API key.

**Check `event.test_event` first.** A delivery from **Send test event** is signed like a real one and can carry a real session's ids, so when it is `True` the handler returns 2xx and does nothing else (the field exists from SDK 2.7; this sample's `>=4.17,<5` covers it).

The webhook handler branches on `event.type`. `charge.succeeded` means the buyer actually paid - do **not** fulfill on `charge.failed`. Unknown event types are acked (200) with no action. ⚠️ **Fulfil from `charge.succeeded`, not `session.succeeded`.** `session.succeeded` can be subscribed, but it is sent only for a payment on the checkout page Von Payments hosts, and `charge.succeeded` is sent for that payment too. Handle one family only, or a hosted-page order is fulfilled twice; `charge.*` covers every payment path.

## Security notes

- **Always use raw body for webhook verification.** This sample uses `request.get_data(as_text=True)` to grab the unparsed body before signature verification. `MAX_CONTENT_LENGTH` caps a request body at 1 MB, so a larger one is refused (`413`) before it is read.
- **The webhook handler is the one place that marks an order paid.** It claims the event id before it handles the event, so a redelivery that arrives while the first is still running is answered `409` and retried later, never run twice. It finds the order by `session_id` and compares `amount` and `currency` with the order before it marks it paid. A figure the event leaves out is read back from the API (`sessions.get`); a mismatch, or a figure nobody can confirm, is held for a person (`needs_review`). The order is marked paid once: a second payment event for an order already paid fulfils nothing and is logged for a person. A `charge.late_payment_kept` (late money you kept: its automatic give-back failed, and Von Payments recorded your decision to keep it) holds an unpaid order for a person (`needs_review`: record the money as kept against `payment_intent_id` and fulfil the order; do not refund it, and if you did not mean to keep it, contact Von Payments); a paid order stays paid. A `charge.succeeded` whose `data` has `late_payment_auto_refunded` set to `true` is never fulfilled and leaves the order as it is: it is a late payment that was refunded in full automatically, so the buyer has the money back. A late `charge.failed` never undoes a payment. If the handler raises, it frees the claim and answers `500`, so the retry runs it again. Keep orders and processed event ids in your database (insert the event id with a unique key before handling; mark the order paid with one conditional update): this sample keeps them in memory, behind one lock, and keeps only the newest 10,000 processed event ids.
- **Rate-limit `/checkout` before you deploy.** Every call creates a session on your key, and this sample has no rate limit or bot protection. Its in-memory order dict refuses new checkouts (`503`) at 10,000 entries: it first frees unpaid orders whose session expired more than 5 days ago (a payment can still complete for up to 24 hours after a session's time limit, and its webhook is then retried for about 79 hours), and never a paid one. The cap protects memory; it is not a rate limit. Behind a proxy or load balancer, take the caller's address from the header your own proxy sets, never from one the caller can send: otherwise one caller looks like many, or every buyer looks like one.
- **Two different secrets.** The webhook signing secret (`whsec_…`, set as `VON_PAY_WEBHOOK_SECRET`) signs webhooks. The API key (`vp_sk_*`) authenticates API calls and is what confirms a return. A per-merchant session signing secret (`ss_*`) is not used: it cannot verify the return redirect.
- **Session IDs are deep-link tokens.** Keep `session_id` / `transaction_id` out of general application logs. `/success` answers with `Referrer-Policy: no-referrer`, so its URL is not passed on to another site.
- **Every page refuses to be framed.** Each response carries `Content-Security-Policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY` and `X-Content-Type-Options: nosniff`, so another site cannot put the Pay button in a hidden frame. The policy has no `form-action`: the Pay form's answer redirects to the checkout page, and browsers check that redirect against it. If you add scripts, styles or images, widen the policy for them.
- **`FLASK_DEBUG` stays off.** `python app.py` turns Flask's debugger on only when `FLASK_DEBUG=true`. Never set it on a server anyone else can reach: the debugger runs code typed into the error page.

## Going to production

- Move `VON_PAY_SECRET_KEY` and `VON_PAY_WEBHOOK_SECRET` into your secret manager. Never commit `.env`.
- Switch from `vp_sk_test_*` to `vp_sk_live_*` after KYC + contract review - see [Going Live](https://docs.vonpay.com/guides/going-live).
- Run behind a real WSGI server (gunicorn, uWSGI) - not Flask's dev server. This sample normally waits up to about 25 seconds for the API (10 seconds a try, one retry), and up to about 80 seconds when the API asks for a long wait with `Retry-After`. gunicorn stops a worker that is busy for more than 30 seconds by default, so give it a margin and more than one thread: `gunicorn --workers 1 --threads 8 --timeout 120 app:app`. While the API is slow, each checkout holds one thread, so `/webhooks` and `/health` can wait behind them: limit how many checkouts run at once in your rate limiter. Keep one worker while orders are in memory: each worker has its own copy.

## Related

- [Quickstart](https://docs.vonpay.com/quickstart)
- [Python SDK reference](https://docs.vonpay.com/sdks/python-sdk)
- [Webhook verification guide](https://docs.vonpay.com/integration/webhook-verification)
- `checkout-express` - Node equivalent
- `checkout-nextjs` - Next.js App Router (cart → redirect)
