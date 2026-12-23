# AGENTS.md - guidance for AI coding agents

You're extending the Von Payments sample apps. This file gives you the facts you
need to do it correctly: the SDK release lines the samples build against, the
guardrails that are easy to get wrong, what the 4.x SDK types cover, and how to
pick a starting sample.

Read this alongside [`llms.txt`](./llms.txt). Keep everything factual - no
invented endpoints, events, or fields. Every claim below was checked against the
samples' code and the published SDK type definitions on **2026-12-23**; when in
doubt, the sample's own `package.json` / `requirements.txt` and the installed
SDK's `.d.ts` files win over this page.

## SDK release lines (checked 2026-12-23)

| Package | Samples pin | Current release | Where |
|---|---|---|---|
| `@vonpay/checkout-node` | `^4.17.0` (lockfiles `4.17.0`) | `4.17.0` | npm - Node / TypeScript server SDK |
| `vonpay-checkout` | `>=4.17,<5` | `4.17.0` | PyPI - Python server SDK (Python 3.9+) |
| `@vonpay/checkout-mcp` | `^8.1.0` (lockfile `8.1.0`) | `8.1.0` | npm - MCP server (`agent-mcp` sample, built and checked on the 8.x line; the pinned `8.1.0` registers 35 tools, including payment reports, subscription changes, subscription products and a subscription's payment tries; `VONPAY_MCP_TOOLS=read` registers only the 14 tools that read, and the sample's config starts with it set and the version pinned (`@vonpay/checkout-mcp@8.1.0`); remove it or set it to `all` for the other tools, which on a sandbox key run with no approval prompt; on a live key every money action and subscription change waits for a person's approval in the MCP host's prompt; in the pinned `8.1.0` a live charge on a saved card also needs the `buyerId` the card was saved with and a live refund needs `amount`, or the call is refused before the person is asked, and a live key is sent to a `VONPAY_BASE_URL` that is not a Von Payments host only when `VONPAY_ALLOW_CUSTOM_BASE_URL=1` and `VONPAY_CUSTOM_BASE_URL_CONFIRM` (set to exactly that URL) are both set) |
| `@vonpay/checkout-cli` | not pinned by any sample | `0.27.0` | npm - CLI |
| `@vonpay/test-cards` | not pinned by any sample | `0.2.1` | npm - the sandbox test cards as data |
| `vora.js` | CDN only; `checkout-embedded` and `funnel-one-click-node` pin `https://js.vonpay.com/v1.54.1/vora.js` with its integrity hash (the auto-updating `/v1/` channel is a stated alternative, not the default) | published builds and hashes in `https://js.vonpay.com/integrity.json` | browser SDK for embedded card fields - **no npm package** |

Rules of thumb:

- **Never pin to a 0.x version.** A caret range on 0.x locks the *minor*, so the
  pin can never move; the samples sat on `^0.9.0` for a year that way, through a
  webhook envelope change and a money bug. Use the `4.x` line for the server SDKs.
- **Always check the sample's own `package.json` (Node) or `requirements.txt`
  (Python)** for the range it is built against rather than assuming. The
  "current release" column above is a point-in-time reading, not a promise.

## Pick a sample by use case

| You want to… | Start from |
|---|---|
| Take a hosted checkout (redirect) on Next.js | `checkout-nextjs` |
| Take a hosted checkout, server-only (Node) | `checkout-express` |
| Take a hosted checkout, server-only (Python) | `checkout-flask` |
| Generate a pay-by-link for a customer | `checkout-paybylink-nextjs` |
| Run a multi-tenant platform (per-merchant credentials) | `platform-integrator-nextjs` |
| Drive auth → capture → refund from your server (Node) | `payment-intents-node` |
| Same, on Python | `payment-intents-python` |
| Handle a 3DS / `requires_action` challenge | `payment-intents-3ds` |
| Save a card and rebill it (subscriptions / MIT) | `saved-cards-mit` |
| Collect card fields in your own page (no redirect) | `checkout-embedded` |
| One-page funnel: save the card at the order button, then a one-click add-on on the same card | `funnel-one-click-node` |
| Receive + verify webhooks | `webhooks-node` |
| Wire an AI agent into the API (MCP) | `agent-mcp` |

## Guardrails (get these right)

1. **Webhook signing secret is NOT the API key.** Verify with the per-endpoint
   `whsec_*` secret (env `VON_PAY_WEBHOOK_SECRET`), not `vp_sk_*`. There is ONE
   signature format: `x-vonpay-signature: t=<unix-seconds>,v1=<hex>` (a second
   `,v1=<hex>` may appear during secret rotation). The signed timestamp is inside
   the header (`t=`), not a separate header. Call
   `vonpay.webhooks.constructEvent(rawBody, signatureHeader, whsec)` (3 args)
   over the **raw** request body.

   The parsed event is an envelope: `{ id: "vp_evt_*", type, created, livemode,
   merchant_id, data }` - the payload is nested under `data`, the merchant id is
   the snake-case `merchant_id`.

   Handle each delivery in this order, as `webhooks-node` does:

   - **Verify** the signature (`constructEvent`). Reject with 400 on failure.
   - **Check `event.test_event === true`** and, if so, return 2xx without doing
     anything else. A "Send test event" delivery is signed like a real one and
     can carry a real session's ids; the field is absent (not `false`) on every
     real event. `livemode: false` does NOT mean "test event" - real payments
     on a test key carry it too.
   - **Dedupe on `id`** in a durable store that all your servers share (the
     sample's in-memory set is for the demo only). Record the id only AFTER the
     handler succeeded: recording it on arrival turns a failed first attempt
     into a permanent drop, so the order is never fulfilled.
   - **Handle** the event. One payment can emit more than one event (for
     example a `charge.*` and a `payment_intent.*` event) with different ids,
     so make the fulfilment itself idempotent on your order, not only on the
     event id. Answer 2xx to an event type you do not handle, log it, and do
     nothing else.

   Event names in the 4.x SDK's typed `WebhookEventType` union:
   `charge.succeeded`, `charge.failed`, `charge.refunded`, `refund.failed`,
   `payment_intent.succeeded`, `payment_intent.failed`, `payment_intent.cancelled`,
   `payment_intent.authorized`, `payment_intent.held_for_review`,
   `session.succeeded`, `session.failed`, `dispute.created`, `dispute.won`,
   `dispute.lost`, `application.approved`, `application.denied`,
   `merchant.ready_for_payments`, `payout.paid`, `payout.failed`,
   `mirror.order.created`, `payment_method.attached`,
   `merchant.card_testing_suspected`, `subscription.created`,
   `subscription.renewed`, `subscription.payment_failed`,
   `subscription.cancelled`, `subscription.updated`,
   `charge.duplicate_refunded` (from 4.13.0; opt-in), `charge.late_payment_kept`
   (from 4.14.0; always delivered, listed or not: late money you kept, no money
   moves, do not refund it and do not treat it as a new sale).

   `payment_intent.authorized` fires only for a `captureMethod: "manual"`
   payment: the money is held, not taken. Do not fulfil on it; capture or void.
   Select it by name when you create or edit a webhook subscription; without
   it, do not count on any webhook for a hold.

   These are **opt-in**. An endpoint receives each one only when it lists it
   by name (a `"*"` subscription does not count), and none is added to an
   existing endpoint for you:

   - `payment_intent.held_for_review` - do NOT fulfil on it. While the payment
     is held, `paymentIntents.retrieve()` reads `requires_action`, so a return
     page stays on "confirming your payment". The outcome arrives later as the
     normal `succeeded` / `failed` events. It is sent once, to the endpoints
     subscribed at that moment, and an endpoint can select it only once the
     merchant dashboard lists it.
   - `payment_method.attached` - not selectable yet.
   - `merchant.card_testing_suspected` - live mode only. It is an alert only:
     nothing was blocked. Review that window's payments and hold fulfilment of
     approved ones you do not recognise.
   - the five `subscription.*` events (typed from SDK 4.4.0; every Node
     sample pins `^4.17.0`).

   `webhooks-node` handles `charge.succeeded` / `charge.failed` /
   `charge.refunded` / `refund.failed` (hosted checkout + refunds) and the five
   `subscription.*` events; `payment-intents-3ds` confirms the terminal state
   from `payment_intent.succeeded` / `payment_intent.failed` and captures on
   `payment_intent.authorized`.

   For subscriptions, as `webhooks-node` does:

   - Build the renewal order from `subscription.renewed`, keyed by
     `subscription_id` + `billing_cycle`.
   - `charge.*` and `payment_intent.*` carry `subscription_id` (and
     `billing_cycle`). It is set when Von Payments charged a subscription (a
     renewal, a "bill now", or the overdue charge taken after a card update)
     and `null` on every other payment, including the sign-up payment. Do not
     fulfil or fail an order from a payment event whose `subscription_id` is
     set: it is not a new purchase. A `charge.refunded` is still a refund.
   - The last `subscription.payment_failed` (with `status: "failed"`) ends the
     membership. No `subscription.cancelled` follows it, so end access there.
   - Events arrive in no guaranteed order, among themselves or relative to
     `charge.*`. Correlate on `payment_intent_id`, and do not let an event
     older than the state you already applied (compare `created`) overwrite it.

   There is **no** `session.expired` and **no**
   `refund.created` event - do not invent them. (An ordinary refund shows up
   as `charge.refunded`; an automatic duplicate refund shows up as
   `charge.duplicate_refunded` instead.)

   `late_payment_auto_refunded` (from 4.13.0): when
   `data.late_payment_auto_refunded === true` on `charge.succeeded`,
   `payment_intent.succeeded` or `charge.refunded`, the payment arrived after
   its checkout was already closed as not paid, and Von Payments refunded it
   in full. Do NOT fulfil, cancel or refund an order on such an event. Match
   it on `payment_intent_id` / `transaction_id`, never on `session_id` (the
   session may also carry the buyer's good payment). The three events arrive
   in no guaranteed order, so judge each on its own. The field is absent,
   never `false`: check `=== true`.

   `charge.duplicate_refunded` (opt-in, from 4.13.0; it cannot be selected
   until the merchant dashboard lists it): an order was paid twice
   and Von Payments refunded the extra payment in full. The order's own
   payment stays paid. Record the duplicate and its refund for your books; do
   NOT refund, cancel or re-fulfil the order. Its ids all name the duplicate
   (the order's payment is only `related_payment_intent_id`); never key it on
   `session_id`. No `charge.refunded` is sent for such a refund.

   ⚠️ **Fulfil from `charge.*`, not `session.succeeded` / `session.failed`.**
   The session events can be subscribed, but they are sent only for a payment
   on the checkout page Von Payments hosts, and `charge.succeeded` /
   `charge.failed` are sent for that payment too. Handle one family only, or a
   hosted-page order is fulfilled twice; `charge.*` covers every paid payment path.

2. **Embedded card fields load `vora.js` from the CDN `<script>`.** Load a
   fixed version with its integrity hash, as `checkout-embedded` and
   `funnel-one-click-node` do:

   ```html
   <script
     src="https://js.vonpay.com/v1.54.1/vora.js"
     integrity="sha384-SZhMd+iYRArjDgHq08tAqKu5WZJ9V6cChe5udrnY3YQXyPlsfseQWqP8oKTaAjhP"
     crossorigin="anonymous"
   ></script>
   ```

   The browser refuses the script if its bytes do not match the hash, so a
   changed or tampered file never runs on your payment page. To move to a newer
   build, change the version and the `integrity` value together, taking the
   hash from `https://js.vonpay.com/integrity.json`
   (`versions["v1.X.Y"].sha384`). The alternative is the auto-updating channel
   `https://js.vonpay.com/v1/vora.js`: you get fixes as soon as they ship, but
   the file changes under you, so it cannot carry an `integrity` attribute and
   nothing checks what runs. Do **not** add or npm-install any processor or
   card-network SDK for embedded checkout - the card is collected in a Von
   Payments hosted iframe, so card data never touches your server or DOM.

   **Build the page's Content Security Policy from the published list.** Each
   vora.js version publishes the sources it needs at
   `https://js.vonpay.com/v<version>/csp.json`, one list for test keys and one
   for live keys (the file's hash is in `integrity.json`). `checkout-embedded`
   and `funnel-one-click-node` keep that file, byte for byte, as
   `public/csp.json` and build their policy from it at start (`vora-csp.ts`),
   with no network. The pinned script tag carries the file's sha384 in
   `data-vora-csp-integrity`, next to the script's own `integrity` value; the
   server hashes the file's bytes before reading them and refuses to start on
   a mismatch. To re-pin vora.js, download the new version's `csp.json` into
   `public/` (never edit it; the sample's `.gitattributes` keeps git from
   changing its line endings) and change the version, `integrity` and
   `data-vora-csp-integrity` together, all three from `integrity.json`. The
   server then picks the list for the key's mode (test or live, from its
   prefix), adds `'self'` to the script, style, image, font and connect
   sources and the API origin to `connect-src` and `frame-src` when
   `VON_PAY_BASE_URL` is set, and sets fixed rules of its own (`default-src
   'self'`, `object-src 'none'`, `frame-ancestors 'none'` and a few more). It
   refuses any `'unsafe-…'` keyword except `'unsafe-inline'` in `style-src`,
   so inline scripts and eval are never allowed (the v1.54.1 list does ask for
   inline styles). It also refuses to start if the file cannot be read, is for
   another version, names a directive the sample does not use, lists a source
   other than an `https://` host or `'self'`, is not valid JSON or has no list
   for the key's mode, and when the script tag has no valid
   `data-vora-csp-integrity`. Neither needs network access to start, but both
   need a key: `checkout-embedded` needs its secret and publishable keys, and
   the funnel refuses to start with neither. A re-pin of vora.js takes effect
   at the next restart.

   Build the card with `vora.elements.create()`, then
   `elements.create("card", { style })` and `card.mount(...)`, and submit with
   `elements.submit()` (`vora.fields` is deprecated). Read the result in this
   order. `error`: no charge was made by this attempt. `charged`,
   `chargeStatus` or `recovered: true` present: the checkout already charged,
   held or started this payment at submit (or cannot say whether money
   moved), and any `token` on the result was used in that charge, so **never
   charge it again from your server**. `charged: true` is captured,
   `"requires_action"` means 3-D Secure first (send the buyer to
   `redirectUrl`), and `"succeeded"` with `charged: false` is an authorized
   hold that your server captures. Capture it with the payment the session
   names (`sessions.get(sessionId).paymentIntentId` while `paymentStatus` is
   `"held"`), never with an id that came through the browser, and only from
   your shop's own system (`checkout-embedded`'s `POST /api/capture` is off
   unless `VON_PAY_SHOP_TOKEN`, 32 or more characters, is set, and takes it
   only as a bearer token). `paymentIntentId` is `null` when more than one
   payment is recorded on the session: check them by hand rather than capture
   either.
   Only a `token` with none of those three
   fields is a plain token that you charge server-side (guardrail 3).
   `checkout-embedded` handles every branch and keeps Pay off once a payment
   is placed.

3. **Charge a saved card / recurring.** On the Node SDK pass
   `paymentMethod: { id: "vp_pmt_*" }` to `paymentIntents.create` (the SDK sends
   `payment_method` on the wire; the Python SDK uses the snake-case name
   directly). **Send `buyerId` on every charge against a saved card.** It is a
   protection that only applies when you send it: if the token was vaulted
   against a buyer and the `buyerId` doesn't match, the server returns
   `404 payment_method_not_found`. If you omit it, nothing rejects the charge -
   which is exactly how a billing job that joins the wrong token to the wrong
   subscriber bills someone else's card. Tokens saved with no buyer on file are
   unrestricted.
   Recurring / merchant-initiated charges add the `mit` block:
   `{ initiator: "merchant", reason: "recurring" | "unscheduled" | "installment", originalTransactionId: "<anchor vpi_* id>" }`.
   Vault a reusable card with `tokens.create({ setupForFutureUse: "off_session" })`.

4. **A return-URL signature is NOT proof of payment.** A declined payment is
   signed just as authentically as an approved one - every one of these samples
   once rendered "Payment successful" on a decline for exactly that reason. Do
   not verify the redirect yourself, and do not try to verify it with a per-
   merchant `ss_*` secret: the redirect is signed with a platform-wide secret,
   so a merchant-side check can never match.

   **Match the return to an order your server created, first.** `confirmReturn`
   answers "did this session succeed?" for ANY session on your account, so a
   success URL copied from another paid order (a cheap one, say) would
   otherwise read as paid for this one. Start from the session this browser
   started (for example a cookie set when you created the session) and that
   order's record on your server, and pass them in. Take the expected values
   only from your server's records, never from the return URL: an
   `expectedSessionId` copied from the URL checks the URL against itself. They
   are optional, and leaving them out silently turns the check off, so when
   there is no recorded order for this browser, do not call `confirmReturn`
   without them - refuse the page. `expectedAmount` is in minor units.
   Two samples bind the return to a server record instead of a browser cookie:
   in `checkout-paybylink-nextjs` the person who pays is not the person who
   made the link, so the link's record is the binding, and
   `platform-integrator-nextjs` checks that the order belongs to the tenant in
   the URL. There, anyone holding the session id from the return URL can open
   that order's confirmation page, so show on it only what the payer already
   knows (the order reference, the amount, paid or not), never customer
   details.

   From SDK 4.7.0 a return can read `paid: false` with `reason: "refunded"`: the
   money was taken and went back, so do not fulfil and do not offer to pay again. A
   return with `needsReview: true` is still a payment: hold the fulfilment and have
   a person check it (`second_payment`, `refund_state_unknown`).

   Use `sessions.confirmReturn(params, undefined, { expectedSuccessUrl,
   expectedKeyMode, maxAgeSeconds, expectedSessionId, expectedAmount,
   expectedCurrency })` (Python: `confirm_return(..., expected_session_id=,
   expected_amount=, expected_currency=)`). It reads the session **from the
   server** and returns `{ paid, status, reason, sessionId, amount, currency,
   signatureValid }`. Branch as the samples do (the HTTP codes are what the
   Express and Flask samples send; the Next.js samples render the same pages
   without setting a status):

   - `reason` is `"missing_session"`, `"session_mismatch"` or
     `"amount_mismatch"` → not this order's payment. Do not show it as paid,
     and do not tell the buyer this order failed either (HTTP 400, "we
     couldn't match this payment to an order").
   - `paid === true` → show the confirmation. **The webhook
     (`charge.succeeded`) is the reliable fulfilment trigger** (unless it
     carries `late_payment_auto_refunded === true`, below): buyers close
     the tab and never load this page. If you also fulfil here, call ONE
     idempotent fulfilment function from both paths, keyed on your order, so
     the two cannot ship it twice (a replayed URL reads `succeeded` again).
   - `reason === "still_pending"` → HTTP 200, neutral "confirming your payment",
     no retry button. On the 3-D Secure path the buyer lands here *before* the
     charge settles; telling them it failed makes them pay twice.
   - anything else not paid → HTTP 402, genuinely not paid.
   - the lookup **threw** → log it and show a neutral page (HTTP 503); "we
     could not check" is not "they did not pay".

   Render `outcome.amount` (from the server), never `params.amount` from the
   query string - the query string is buyer-controlled.

5. **Sandbox test cards.** A sandbox runs on its payment provider's test
   environment, which runs 3-D Secure on every card payment, so only these
   cards work, with expiry `03/30` and CVC `100`:

   | Card | What happens |
   |---|---|
   | `4111 1111 1110 1203` (Visa) / `5200 0000 0000 1203` (Mastercard) | 3-D Secure with no challenge: approves |
   | `4111 1111 1118 1072` (Visa) / `5240 0000 0000 1072` (Mastercard) | 3-D Secure challenge: pass or fail |
   | any card above at an order total of 2,000.12 (`amount: 200012`) | Declined by the card's issuer |

   Common numbers such as `4242 4242 4242 4242` are declined. A card payment can
   pause for 3-D Secure, so always send a return URL. If the merchant's dashboard
   shows different test cards for their sandbox, those win. The same list is
   published as data in `@vonpay/test-cards`, and the MCP server's
   `vonpay_checkout_list_test_cards` tool returns it (in
   `@vonpay/checkout-mcp` 8.1.0, which the sample pins).

## What the 4.x types cover

The local type bridges the 0.9-era samples needed are no longer required:

- `paymentMethod`, `returnUrl`, `buyerId`, `mit`, `captureMethod` and
  `sessionId` are typed on `CreatePaymentIntentParams`.
- `PaymentIntent.nextAction` is typed as `PaymentIntentNextAction | null`,
  i.e. the structured `{ type: "redirect_to_url", redirectToUrl: { url } }`
  object (the SDK camel-cases the wire key `redirect_to_url`).
- `payment_intent.*` and `subscription.*` events are members of the typed
  `WebhookEvent` union (the subscription payload is `SubscriptionEventData`).
- `minorUnitDigits(currency)` and `formatMinorUnits(amount, currency)` are
  exported (since `3.0.0`): the number of decimals the API uses for a
  currency, or `undefined` (never a guess) when the code is not a currency
  the API knows or its decimals are still being confirmed. `checkout-nextjs`,
  `checkout-express` and `platform-integrator-nextjs` format amounts with
  `minorUnitDigits`; the browser-side code
  in `checkout-embedded` and `checkout-paybylink-nextjs` carries a copy of
  the same table, because the server SDK cannot run in a browser.

- `PaymentIntentStatus`: fulfil only on `succeeded` (or the `charge.succeeded`
  webhook). `authorized` is a hold: capture or void it. `captured` means the
  capture was submitted and is still pending at the processor; it can still
  become `failed`. `processing` (typed from 4.15.0) and `requires_action`
  without `nextAction` are not settled: do not charge again and do not
  fulfil; read the payment again or wait for the webhook. Treat a status you
  do not know as pending, never as paid or failed. `checkout-embedded`,
  `funnel-one-click-node` and `saved-cards-mit` do this.

None of the samples carry the old local type bridges any more; don't
reintroduce them.

## Conventions when extending a sample

- Keep files short and explicit; no hidden imports. Samples are written to be
  paste-friendly into an agent context.
- Use the typed SDK surface - don't hand-roll HMAC or raw `fetch` for anything
  the SDK already does (sessions, intents, tokens, webhook verification, return
  confirmation).
- Use sandbox keys (`vp_sk_test_*`) for development. `vp_pmt_test_*` tokens are
  sandbox-only.
- Amounts are in minor units. Never divide or multiply by 100: JPY has 0
  decimals and KWD has 3. Use the SDK's `minorUnitDigits`.
- Pass an `idempotencyKey` on every create-style call (Node: the `RequestOptions`
  second argument; Python: the `idempotency_key=` keyword) so retries are safe.
  A repeat of an attempt keeps its key: a new key per retry turns a retry
  into a second charge (a new key only after an answered refusal, below).
  The announced cut-off (28 October 2026) has passed: the API may refuse a
  payment-intent create without one (`400 idempotency_key_required`, nothing
  is charged), and some payment connections already do.
- A failed charge moved no money ONLY when the API answered a 4xx other than
  `408`, `409` or `499`, and `nextAction` is not `"reconcile"`. A `409` (for
  example `charge_already_in_flight`) means another attempt exists on this
  payment and may have charged the card. Treat it, a 5xx, a timeout and a
  dropped connection as "may have charged": never retry with a new card or a
  new idempotency key. Hold the order until the payment is read back or the
  webhook says. `checkout-embedded` and `funnel-one-click-node` do this.
- Send `sessionId` on `paymentIntents.create` only for the purchase that
  checkout session was created for: it arms the double-charge guard. Omit it
  on a later, separate purchase (an upsell, a renewal). Older 4.x type
  comments call it "safe to always send"; that is wrong for a session the
  buyer pays in the browser. Once that session's own payment has started, or
  the session has ended, a charge naming it is refused `409`
  (`session_already_completed`, or `session_payment_in_progress` while that
  payment is still running), and the guard answers `503 service_unavailable`
  when it cannot read the session. The request charged nothing, but the
  session's own payment may have: never treat it as a decline, and never
  create another payment intent for this purchase. Wait for the `charge.*`
  webhook or read the session. A 503 is retried with the same key.
- `VON_PAY_BASE_URL` is the Von Payments API host. It is optional: leave it
  unset for `https://checkout.vonpay.com`, which serves live and test keys.
  Your app's own public address is a different setting, `APP_URL`, in
  `checkout-express`, `checkout-flask`, `checkout-nextjs`,
  `checkout-paybylink-nextjs` and `platform-integrator-nextjs`. An old
  name (`BASE_URL`, `NEXT_PUBLIC_BASE_URL`) set without `APP_URL` is refused
  with a message to rename it: `checkout-express` and `checkout-flask` do not
  start, and the Next.js samples refuse each request that needs the address.
  `payment-intents-node`, `payment-intents-3ds`,
  `payment-intents-python`, `saved-cards-mit` and `funnel-one-click-node` take
  the address the bank's 3-D Secure page sends the buyer back to as
  `VON_PAY_RETURN_URL`. Inside `saved-cards-mit`, a constant named `BASE_URL`
  holds the API host (read from `VON_PAY_BASE_URL`), not the app's address.
  Never put your app's address in `VON_PAY_BASE_URL`: your secret key is sent
  there.
- Keep the hosted-checkout address check. `checkout-express`,
  `checkout-flask`, `checkout-nextjs`, `checkout-paybylink-nextjs` and
  `platform-integrator-nextjs` send the buyer to the session's checkout
  address only when it is `https` on the hosted checkout's host, with no user
  name or password in it. Any other address is refused, never followed.
- The Node SDK sends the API version `2026-04-14` (4.13.0 to 4.17.0) unless
  you pass `apiVersion`. The API honours only `2026-04-14` today and serves
  any other value as `2026-04-14` with no error (the SDK's own source comment,
  4.17.0), so passing another date pins nothing. Only
  `platform-integrator-nextjs` passes it, set to `2026-04-14`, to keep it
  explicit for a platform's adapter contract.
- Keep the staff sign-in. In `checkout-paybylink-nextjs` and
  `platform-integrator-nextjs`, `proxy.ts` puts every page and route behind
  HTTP Basic auth with `ADMIN_TOKEN`, except the buyer's return page,
  `/api/webhooks` and Next.js static files. In production (`NODE_ENV=production`) those routes answer
  `403` until `ADMIN_TOKEN` is set. A new page or route is gated by default;
  add a path to the exception list in `proxy.ts` only when buyers must reach
  it. It is a stand-in: replace it with your own sign-in before deploying.
- Stay factual and leak-clean: no internal codenames, no dropped-vendor names,
  no internal infra/flag references. This is a public repo.

## How this repo is maintained

The sample folders are published here from the Von Payments SDK repository
and compared against it daily. Fixes to a sample land there first and are
synced here; a change made only to a sample folder in this repo is reported as
drift and overwritten by the next sync. The top-level files (this file,
`llms.txt`, `README.md`, `CLAUDE.md`, `LICENSE`, `.gitattributes`,
`.gitignore`, `renovate.json`, `.github/`, `scripts/`, `.claude/`) are owned here.
Sample bugs: open an issue on this repo.

## Docs

- Quickstart - https://docs.vonpay.com/quickstart
- SDK references - https://docs.vonpay.com/sdks
- API / webhooks / errors / test cards - https://docs.vonpay.com/reference
