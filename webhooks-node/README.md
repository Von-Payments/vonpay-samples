# Von Payments - webhook receiver sample (Node + Express)

A standalone reference integration showing how to **receive, verify, and process** Von Payments webhooks. The other samples in this repo show how to *send* API calls - this one shows how to handle the asynchronous events Von Payments delivers back to you.

- **Stack:** Node 20+, Express 5, TypeScript strict, ESM
- **SDK:** [`@vonpay/checkout-node`](https://www.npmjs.com/package/@vonpay/checkout-node) 4.x (`^4.17.0`)
- **Best for:** any merchant or integrator that needs to react to settlement, failures, or refunds

## What it demonstrates

| Route | Header | Secret | Events |
|---|---|---|---|
| `POST /webhooks/vonpay` | `x-vonpay-signature: t=<unix>,v1=<hex>` | Per-endpoint `whsec_*` | `charge.succeeded`, `charge.failed`, `charge.refunded`, `refund.failed`, `charge.late_payment_kept`, and the five `subscription.*` events |

The handler shows:

- **One-call verify + parse** with the SDK's `webhooks.constructEvent` - it verifies the HMAC, enforces the replay window, accepts a rotation grace signature, and returns a typed event. No hand-rolled crypto.
- **Raw-body parsing** (`express.raw` mounted *before* `express.json`) - webhook signatures are computed over the original bytes, not over re-serialized JSON.
- **Idempotent processing** - two guards, so a redelivery (after a 5xx, a manual resend, or a secret rotation) doesn't double-fulfill:
  - The event id is **claimed before the handler runs** (`claimEvent` in `app.ts`). A delivery of an event that is done gets `200` and does nothing; a delivery that arrives while another is still handling the same event gets `409`, so it is retried later instead of running the handler a second time. The claim is marked done only after the handler succeeded, and freed when it failed.
  - Fulfilment is keyed to the **order** (`claimPaid`): the session the payment is for, or the payment itself when there is no session. A second, different event for an order that is already paid (a second payment on the same checkout, say) fulfils nothing and is logged for a person to check.
- **Correct error responses** - `400 { error: "Invalid signature" }` on verification failure; `500` when your handler fails *after* a valid signature, so Von Payments retries the delivery (the event is not marked done, so the retry runs the handler again); `200` only after the handler succeeded, or for a duplicate it already handled.
- **Safe logging** - log `err.message`, never the full error object or the raw body (both can carry signature/HMAC bytes and, on a future schema bump, PII).

## 5-minute setup

### 1. Get sandbox keys

Sign up at [app.vonpay.com](https://app.vonpay.com), then `/dashboard/developers` → **Activate Vora Sandbox**. You'll get a `vp_sk_test_…` secret key.

Create a webhook endpoint at `/dashboard/developers/webhooks` - that mints the per-endpoint `whsec_…` signing secret you'll verify against. It's shown **once** at create time; store it immediately.

### 2. Configure + run

```bash
cp .env.example .env
# edit .env - paste in vp_sk_test_… and whsec_…

npm install
npm run dev
```

Server starts on `http://localhost:3000`. Hit `GET /` for a route reference.

### 3. Test locally

The fastest way to test verification end-to-end is the CLI: it signs a synthetic event the same way the live delivery engine does (the same `x-vonpay-signature` header and HMAC), and it can target `localhost` directly (no tunnel needed). The CLI never signs with your API key. Give it the secret your server verifies with, the `VON_PAY_WEBHOOK_SECRET` in your `.env`, through `VONPAY_CLI_SIGNING_SECRET` (or `--signing-secret`); without one it makes a new random secret each run and prints it, and this server would reject the event:

```bash
npm install -g @vonpay/checkout-cli
vonpay checkout login
export VONPAY_CLI_SIGNING_SECRET=whsec_your_endpoint_signing_secret   # the same value as VON_PAY_WEBHOOK_SECRET in .env
vonpay checkout trigger charge.succeeded --url http://localhost:3000/webhooks/vonpay
```

A passing test means your signature verification is correct, not just that the JSON parsed.

To receive **real** deliveries from a sandbox checkout, the endpoint needs a publicly-reachable URL:

- **ngrok** - `ngrok http 3000`, then register `https://….ngrok-free.app/webhooks/vonpay` in the dashboard.
- **cloudflared** - `cloudflared tunnel --url http://localhost:3000`. Same idea, no account needed.

Register the public URL in the dashboard at [app.vonpay.com/dashboard/developers/webhooks](https://app.vonpay.com/dashboard/developers/webhooks), choose the events you want, then complete a sandbox checkout to fire `charge.succeeded`.

> ⚠️ **Fulfil from `charge.succeeded`, not `session.succeeded`.** `session.succeeded` can be subscribed, but it is sent only for a payment on the checkout page Von Payments hosts, and `charge.succeeded` is sent for that payment too. Handle one family only, or a hosted-page order is fulfilled twice; `charge.*` covers every payment path.

See the [test-in-sandbox guide](https://docs.vonpay.com/guides/test-in-sandbox) for the full sandbox flow.

### 4. Expected log output

A successful delivery prints one structured JSON line per event (note: business IDs like `sessionId` / `transactionId` are deliberately kept out of the log line - they are sensitive deep-link tokens):

```json
{"level":"info","route":"/webhooks/vonpay","event":"charge.succeeded","msg":"order_fulfilled","merchantId":"merch_abc123","amount":1499,"currency":"USD"}
```

A redelivery (same event after a transient 5xx) never reaches the handler at all. It short-circuits before the switch and prints:

```json
{"level":"info","route":"/webhooks/vonpay","msg":"duplicate_delivery_ignored","event":"charge.succeeded","dedupeKey":"vp_evt_..."}
```

…and answers `200 {"received":true,"deduped":true}`. The 200 is deliberate: the delivery was accepted, we had simply already acted on it. A non-2xx would make the sender retry the duplicate it just sent.

A redelivery that arrives while the first delivery is still being handled prints `"msg":"delivery_in_progress"` and answers `409`: if the first one fails, the event must still be retried, so this one is not acknowledged.

A bad signature:

```json
{"level":"warn","route":"/webhooks/vonpay","msg":"signature_verification_failed","error":"Webhook signature verification failed"}
```

## File layout

```
webhooks-node/
├── server.ts           # reads the settings and starts the app
├── app.ts              # Express app - webhook route, its handlers, health
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
└── README.md
```

## Key code

**Verification + parse** is one SDK call. The signed timestamp lives *inside* the `x-vonpay-signature` header (the `t=` part) - there is no separate timestamp header:

```typescript
const event = vonpay.webhooks.constructEvent(
  req.body,                            // raw Buffer from express.raw
  req.headers["x-vonpay-signature"],   // t=<unix>,v1=<hex>
  webhookSecret,                       // whsec_* - NOT your API key
);
```

`constructEvent` parses the header, recomputes `HMAC_SHA256(secret, "${t}.${rawBody}")`, timing-safe-compares against each `v1=` entry (it accepts on any match, so a secret rotation drops no events), enforces the replay window (reject if `now − t > 5 min` or `t − now > 30 sec`), and returns a typed `WebhookEvent`. It throws on any failure - catch it and return `400`.

**Check `event.test_event` first.** A delivery from **Send test event** is signed like a real one and can carry a real session's ids, so when it is `true` the handler returns 2xx and does nothing else (the field is typed from SDK 2.7.0; this sample's `^4.17.0` covers it). It runs before the dedupe step.

**Raw-body parsing** is mounted on the webhook route ONLY:

```typescript
app.use("/webhooks/vonpay", express.raw({ type: "application/json", limit: "1mb" }));
app.use(express.json()); // anything else gets parsed JSON
```

If `express.json()` runs first, the original bytes are gone and the HMAC will not match. This is the most common webhook bug we see in the wild.

## Subscriptions

If you sell memberships, select the five subscription events **by name** on your endpoint: `subscription.created`, `subscription.renewed`, `subscription.payment_failed`, `subscription.cancelled`, `subscription.updated`. An endpoint subscribed to `"*"` does not receive them. All five carry the same `data` with the subscription's current state (`status`, `renewal_amount`, `next_bill_at`, `metadata` — your sign-up metadata, as sent — and more), so each handler can simply apply it.

`handleSubscriptionEvent` in `app.ts` shows one handler per event:

| Event | What the sample does | What your system does |
|---|---|---|
| `subscription.created` | Stores the membership | Link `subscription_id` to your record, by `payment_intent_id` or by your ids in `metadata` |
| `subscription.renewed` | Creates ONE renewal order per subscription and `billing_cycle` | Build the renewal order here: same item, amount `amount`, payment `payment_intent_id` |
| `subscription.payment_failed` | Marks past due, keeps `decline_code`; `status: "failed"` = ended | On `failed`, end the membership: no `subscription.cancelled` follows |
| `subscription.cancelled` | Marks cancelled with `cancel_reason` | Any cancel (your API, staff, the customer, a chargeback). No refund is implied |
| `subscription.updated` | Applies the new state; logs `changed_fields` and `actor` | Show who changed what in your support view |
| `charge.*` / `payment_intent.*` with a `subscription_id` (not `charge.refunded`) | Logs it as a renewal payment | Never fulfil it, or fail an order, as a new purchase: the order comes from `subscription.renewed`, a failed renewal from `subscription.payment_failed`. A refund of a renewal charge is still a refund |
| `charge.succeeded` with `late_payment_auto_refunded: true` | Logs `late_payment_auto_refunded_not_fulfilled` | Do not fulfil, cancel or refund an order on it: a late payment was refunded in full automatically. The `charge.refunded` that goes with it (`reason: "abandoned_payment_reversed"`) is not a refund of a sale either |
| `charge.late_payment_kept` | Logs a warning with the `payment_intent_id`: a person must check it | Late money that you kept: its automatic give-back failed, and Von Payments recorded your decision to keep it. No money moves on it: record it as kept against `payment_intent_id` for your books. A person checks the order: one still unpaid was paid after all, late, so they fulfil it; a paid order stays paid. Do not refund it, and do not treat it as a new sale. If you did not mean to keep it, contact Von Payments |
| `refund.failed` with `reason_code: "late_payment_reverse_failed"` | Logs it | Do not refund it: Von Payments' team finishes that give-back |
| Any event type it does not know, `subscription.*` included | Logs it and acknowledges with `200` | Never fail a delivery you do not recognise |

Two guards make a repeat harmless: the event-id guard on the route, and the `subscription_id` + `billing_cycle` key on renewal orders (two different events for the same cycle still create one order).

Events arrive in **no guaranteed order**, `charge.*` and `subscription.*` included. The sample applies a subscription's state only from an event at least as new (the envelope `created`) as the newest one it applied, so a late, older event cannot bring an ended membership back; a late `subscription.renewed` still creates its order. Where order matters to you, re-read the subscription with `subscriptions.retrieve(id)`.

## Going to production

Before flipping this code at `vp_sk_live_*`:

- **Persistent idempotency store.** The in-memory maps evaporate on process restart and do not deduplicate across instances behind a load balancer. Keep the sample's order: claim the event before handling it, and count it as handled only AFTER the handler succeeded. Recording it as handled on arrival turns a failed first attempt into a dropped order, because every retry then reads as a duplicate. Replace the event map with one of:
  - Postgres: a `processed_events` table with a UNIQUE event id and a `status` column. Claim with `INSERT … (event_key, status) VALUES ($1, 'processing') ON CONFLICT DO NOTHING`; zero rows inserted means another delivery has it (answer 200 if its status is `completed`, else 409). Set `completed` after the handler succeeds; delete the row if the handler throws, so the retry can claim it.
  - Redis: claim with `SET event:<key> processing EX 300 NX` (nil means another delivery has it), then `SET event:<key> completed EX 86400` after the handler succeeds, and `DEL event:<key>` if it throws. The short expiry on the claim frees the key if the process dies mid-handler.
- **Log carefully.** The structured log lines above are the right shape - event type, merchant id, amounts. **Never log the secret, never log the raw body** (it contains the signature, and on a future schema bump may carry PII), and keep session/transaction IDs out of general application logs - they are deep-link tokens with the same trust boundary as the API key.
- **Monitor delivery failures.** Alert on `level:warn route:/webhooks/vonpay msg:signature_verification_failed` - a sustained spike means the secret is out of sync or someone is probing your endpoint. Alert separately on `level:error msg:handler_failed_after_verification` - that's a bug *you* shipped, not a bad signature.
- **Move the secrets out of `.env`.** Production secret managers: AWS Secrets Manager, HashiCorp Vault, GCP Secret Manager, Doppler, 1Password Secrets Automation. Never check `.env` into git (the `.gitignore` here already blocks it; respect it).
- **Rotate signing secrets on a schedule.** Endpoint-secret rotation is an immediate cutover - during the brief overlap the delivery engine may sign with two secrets and emit a second `v1=` entry, which `constructEvent` already accepts. Deploy the new secret to your env before completing the rotation in the dashboard. See [Webhook Signing Secrets → Rotate](https://docs.vonpay.com/integration/webhook-secrets).
- **Respond fast, work async.** This sample logs synchronously for clarity. In production, push the verified event onto a queue (SQS, BullMQ, Inngest, Trigger.dev) and `res.status(200)` immediately - delivery times out at ~10 seconds and a slow handler triggers retries which compound under load.

## A note on abandoned carts

There is no `session.expired` / "buyer abandoned the checkout" event today. The catalog only fires once a charge is attempted - a buyer who lands on the hosted checkout and closes the tab never produces an event. If you need abandoned-cart signals, poll `GET /v1/sessions/:id` after the session's TTL elapses. See [Webhooks → What this surface doesn't cover today](https://docs.vonpay.com/integration/webhooks).

## References

- [Webhooks](https://docs.vonpay.com/integration/webhooks) - overview, envelope, headers, retry behavior, best practices
- [Webhook signature verification](https://docs.vonpay.com/integration/webhook-verification) - the canonical algorithm + reference verifiers in five languages
- [Webhook event reference](https://docs.vonpay.com/integration/webhook-events) - full event catalog + per-event payload shapes
- [Webhook signing secrets](https://docs.vonpay.com/integration/webhook-secrets) - create, view-once, rotate, revoke
- [Webhook retries](https://docs.vonpay.com/integration/webhook-retries) - schedule, response-code semantics, circuit breaker
- [Test in sandbox](https://docs.vonpay.com/guides/test-in-sandbox) - end-to-end sandbox walkthrough

## Tested against

`@vonpay/checkout-node` 4.17+ · Node 20+ · Express 5
