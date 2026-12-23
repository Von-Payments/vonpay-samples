"""Von Payments Checkout — Flask sample app."""

import os
import threading
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import urlsplit
from typing import Any, Dict, Optional, Tuple

import httpx
from flask import Flask, Response, redirect, request, jsonify
from flask.typing import ResponseReturnValue
from markupsafe import escape
from vonpay.checkout import VonPayCheckout, VonPayError

app = Flask(__name__)
# A real webhook delivery is a few kilobytes. Flask refuses a larger body (413)
# before reading it, so an unsigned request cannot make this app buffer more.
app.config["MAX_CONTENT_LENGTH"] = 1024 * 1024

API_KEY = os.environ["VON_PAY_SECRET_KEY"]
# Per-endpoint webhook signing secret (whsec_…), shown once when you create the
# webhook endpoint. This is NOT your API key.
#
# Refuse to start when it is missing or still the .env.example placeholder:
# verifying against an empty or published value would accept a forged delivery.
WEBHOOK_SECRET = os.environ.get("VON_PAY_WEBHOOK_SECRET", "").strip()
if not WEBHOOK_SECRET or WEBHOOK_SECRET == "whsec_your_endpoint_signing_secret":
    raise SystemExit(
        "VON_PAY_WEBHOOK_SECRET is required (whsec_...). Copy .env.example to .env "
        "and set it to your endpoint's signing secret."
    )
# The old name of APP_URL: say so instead of starting with the wrong address.
if "BASE_URL" in os.environ and "APP_URL" not in os.environ:
    raise SystemExit("BASE_URL was renamed to APP_URL. Rename it in .env.")
# This app's own public address, e.g. https://shop.example.com when deployed.
# The return URL is built from it; on https the checkout cookie is marked Secure.
APP_URL = os.environ["APP_URL"].rstrip("/")

# The SDK targets production by default; a ``vp_sk_test_*`` key runs in sandbox
# mode there (no separate host). Override VON_PAY_BASE_URL only if support
# directs you elsewhere. (APP_URL above is THIS app's own address.)
VON_PAY_BASE_URL = (
    os.environ.get("VON_PAY_BASE_URL", "").rstrip("/") or "https://checkout.vonpay.com"
)

# Shorter than the SDK's defaults (30 s a try, 2 retries): this client only
# creates and reads sessions, and a buyer is waiting on each call. ⛔ Do not
# shorten a client that captures or voids: a timeout there leaves a result
# nobody knows.
checkout = VonPayCheckout(
    API_KEY, base_url=VON_PAY_BASE_URL, timeout=10.0, max_retries=1
)


# What a call to the API can raise: the API's answer (VonPayError), or no answer
# at all (a timeout, a dropped connection), which the SDK passes on from httpx.
API_ERRORS = (VonPayError, httpx.HTTPError)


def _error_name(e: Exception) -> str:
    """One word for a log line: the API's error code, or the kind of network error."""
    return e.code if isinstance(e, VonPayError) else type(e).__name__


@app.get("/")
def index():
    return """
    <h1>Von Payments Checkout — Flask</h1>
    <form method="POST" action="/checkout">
        <button type="submit">Pay $14.99</button>
    </form>
    """


# The order each checkout session was created for, keyed by session id. In
# memory for the sample; a real app keeps this in its database (and the webhook
# handler marks the same row paid).
ORDERS_BY_SESSION: Dict[str, Dict[str, Any]] = {}

# The cookie that ties a return to the browser that started the checkout. It
# holds a random reference that only this server maps to the session, not the
# session id itself: the session id is in the return URL for anyone to read.
CHECKOUT_COOKIE = "vonpay_checkout_ref"
SESSION_BY_CHECKOUT_REF: Dict[str, str] = {}

# ⚠ In memory, so a flood of POST /checkout grows these maps. At the cap this app
# first frees old UNPAID orders, then refuses new checkouts (503) rather than
# forget an order someone may be paying. The cap protects this process's memory;
# it is not a rate limit. A real app keeps orders in its database.
MAX_STORED_CHECKOUTS = 10_000

# How long after its session expired an unpaid order is kept. A payment can still
# complete after the session's time limit: the API keeps a payment that is
# waiting on the bank open for up to 24 hours past it, and not every late payment
# is refunded automatically. Its webhook is then retried for about 79 hours. So
# about 103 hours, rounded up to five days.
FREE_AFTER_EXPIRY_SECONDS = 5 * 24 * 60 * 60


def _expires_at(value: Any) -> Optional[float]:
    """The session's expiry as a unix time, or None when it cannot be read."""
    if not isinstance(value, str):
        return None
    try:
        # Python 3.9 and 3.10 do not read a trailing "Z".
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def _free_expired_orders(now: Optional[float] = None) -> None:
    """Forget orders nobody can pay any more.

    Unpaid ("pending" or "failed"), with a session that expired more than
    FREE_AFTER_EXPIRY_SECONDS ago. ⛔ A paid or needs_review order is never
    freed, whatever its age, nor one the return page saw paid, nor one whose
    expiry is unknown.
    """
    now = time.time() if now is None else now
    for session_id, order in list(ORDERS_BY_SESSION.items()):
        if order["status"] not in ("pending", "failed") or order.get("seen_paid"):
            continue
        expires_at = order.get("expires_at")
        if expires_at is None or expires_at + FREE_AFTER_EXPIRY_SECONDS >= now:
            continue
        ORDERS_BY_SESSION.pop(session_id, None)
        SESSION_BY_CHECKOUT_REF.pop(order.get("checkout_ref", ""), None)


_last_look = float("-inf")


def _has_room_for_checkout() -> bool:
    """Room for one more order. Looks for orders to free only when the store is full.

    At most one look a second: while the store is full of recent orders, a look
    frees nothing.
    """
    global _last_look
    if len(ORDERS_BY_SESSION) >= MAX_STORED_CHECKOUTS and time.monotonic() - _last_look >= 1:
        _last_look = time.monotonic()
        _free_expired_orders()
    return len(ORDERS_BY_SESSION) < MAX_STORED_CHECKOUTS

# Webhook event ids (``vp_evt_*``): "processing" while one delivery handles the
# event, "done" once the handler succeeded. A real app keeps these in a table
# with a UNIQUE event id. At most HANDLED_EVENT_CAP ids are kept, so a flood of
# signed deliveries cannot grow it without limit.
HANDLED_EVENT_IDS: Dict[str, str] = {}
HANDLED_EVENT_CAP = 10_000
# Flask serves requests on several threads: one lock makes each claim and each
# order change a single step that two deliveries cannot interleave.
_STATE_LOCK = threading.Lock()


def _claim_event(event_id: str) -> str:
    """Claim an event BEFORE handling it.

    Returns "claimed" when this delivery now owns the event, else the state
    another delivery left: "processing" or "done". ⛔ Claim first, record
    "done" only on success: checking, handling, then marking lets a retry that
    arrives during a slow handler run it twice, and marking "done" on arrival
    drops the event for good when the handler fails. In a database: INSERT the
    event id as 'processing' with ON CONFLICT DO NOTHING.
    """
    with _STATE_LOCK:
        state = HANDLED_EVENT_IDS.get(event_id)
        if state is not None:
            return state
        if len(HANDLED_EVENT_IDS) >= HANDLED_EVENT_CAP:
            # Forget the oldest finished id. A forgotten id reads as new again if
            # it is ever redelivered: one more reason to keep these in a table.
            oldest = next((k for k, v in HANDLED_EVENT_IDS.items() if v == "done"), None)
            if oldest is not None:
                del HANDLED_EVENT_IDS[oldest]
        HANDLED_EVENT_IDS[event_id] = "processing"
        return "claimed"


def _finish_event(event_id: str) -> None:
    """The handler succeeded: the event is done (moved to newest, for the cap)."""
    with _STATE_LOCK:
        HANDLED_EVENT_IDS.pop(event_id, None)
        HANDLED_EVENT_IDS[event_id] = "done"


def _release_event(event_id: str) -> None:
    """The handler failed: free the claim, so the retry runs the handler again."""
    with _STATE_LOCK:
        if HANDLED_EVENT_IDS.get(event_id) == "processing":
            del HANDLED_EVENT_IDS[event_id]


_CHECKOUT_ORIGIN = urlsplit(VON_PAY_BASE_URL)


def _is_hosted_checkout_url(value: Any) -> bool:
    """True for an address on the hosted checkout: the API's own scheme and host
    (the checkout page lives there; no separate host), with no user name or
    password in it. Any other address is refused, never followed."""
    if not isinstance(value, str):
        return False
    try:
        url = urlsplit(value)
        host = url.netloc
    except ValueError:
        return False
    return (
        url.scheme == _CHECKOUT_ORIGIN.scheme
        and host == _CHECKOUT_ORIGIN.netloc
        and url.username is None
        and url.password is None
    )


def _claim_paid(order: Dict[str, Any]) -> bool:
    """Mark the order paid, once: True when this call moved it to "paid".

    A second event for the same order (a second payment on the session, say)
    changes nothing. Only from pending or failed: an order held for a person
    stays held. In a database this is one conditional write, in the same
    transaction as the fulfilment job it queues: ``UPDATE orders SET status =
    'paid' WHERE id = %s AND status IN ('pending', 'failed') RETURNING id``.
    """
    with _STATE_LOCK:
        if order["status"] not in ("pending", "failed"):
            return False
        order["status"] = "paid"
        return True


# ⚠ Before deploying, rate-limit /checkout (per IP and per buyer) and put bot
# protection in front of it. Every call creates a checkout session on your key,
# and an open route like this is what card testers look for. This sample has
# neither.
@app.post("/checkout")
def create_checkout():
    if not _has_room_for_checkout():
        return jsonify({"error": "Too many checkouts. Please try again later."}), 503
    # Stand-in for YOUR order id — in a real app, create the order first and use its id.
    order_id = f"order_{uuid.uuid4()}"
    amount = 1499
    currency = "USD"
    try:
        session = checkout.sessions.create(
            amount=amount, currency=currency, country="US",
            success_url=f"{APP_URL}/success",
            metadata={"order_id": order_id},
            # Key on YOUR order id. Here orderId is made per request, so this only dedupes the SDK's own retry of this call; to dedupe a double-click or refresh, create the order first and reuse its id.
            idempotency_key=f"session:{order_id}",
        )
    except API_ERRORS as e:
        # One line, not a traceback per request. The code only: the API's own
        # wording is for you, not for the buyer.
        app.logger.error("Checkout error: %s", _error_name(e))
        return jsonify({"error": "Failed to create checkout session"}), 500
    # ⛔ The buyer is sent only to the hosted checkout (see _is_hosted_checkout_url).
    if not _is_hosted_checkout_url(session.checkout_url):
        app.logger.error("Checkout error: the session's checkout address is not the hosted checkout. Not followed.")
        return jsonify({"error": "Failed to create checkout session"}), 500
    # Remember which order this session pays for, on YOUR server. The return
    # page looks the order up from this record, never from the URL.
    checkout_ref = str(uuid.uuid4())
    ORDERS_BY_SESSION[session.id] = {
        "order_id": order_id,
        "amount": amount,  # minor units, exactly as sent above
        "currency": currency,
        "status": "pending",
        # When the session stops working (None: unknown, so never freed), and
        # the cookie reference that is freed together with the order.
        "expires_at": _expires_at(session.expires_at),
        "checkout_ref": checkout_ref,
    }
    response = redirect(session.checkout_url)
    # And tie the return to this browser, by a random reference mapped to the
    # session on this server. HttpOnly: page scripts cannot read it.
    # SameSite=Lax: it still comes back on the redirect from checkout.
    SESSION_BY_CHECKOUT_REF[checkout_ref] = session.id
    response.set_cookie(
        CHECKOUT_COOKIE,
        checkout_ref,
        httponly=True,
        samesite="Lax",
        path="/",
        secure=APP_URL.startswith("https://"),
    )
    return response


@app.post("/webhooks")
def webhooks() -> ResponseReturnValue:
    # Annotated so a type checker reads this body: an unannotated function is
    # skipped by default, and this is the handler where a typo costs money.
    body = request.get_data(as_text=True)
    # The signed timestamp lives inside the signature header (t=,v1=) — there
    # is no separate timestamp header.
    signature = request.headers.get("X-VonPay-Signature", "")

    try:
        event = checkout.webhooks.construct_event(body, signature, WEBHOOK_SECRET)
    except VonPayError as e:
        print(f"Webhook verification failed: {e.code}")
        # 400, not 401: the request is malformed or unverifiable, not an auth
        # challenge — there is no credential the caller could supply to retry
        # successfully. Every other sample returns 400 here, and the delivery
        # engine treats 4xx as a non-retryable bad request either way.
        return jsonify({"error": "invalid_signature"}), 400

    # A "Send test event" delivery is signed and can carry a real order's ids: acknowledge it and do nothing else.
    if event.test_event:
        return jsonify({"received": True})

    # Claim ``event.id`` (``vp_evt_*``, unique per outbound event) BEFORE
    # handling it. A redelivery (after a timeout or a 5xx, or a manual resend)
    # carries the same id: once done, acknowledge it with 200 and do nothing
    # else. While another delivery of it is still being handled, answer 409, not
    # 200: if that one fails, the event must still be retried.
    claim = _claim_event(event.id)
    if claim == "done":
        return jsonify({"received": True, "deduped": True})
    if claim == "processing":
        return jsonify({"error": "event_in_progress"}), 409

    # Branch on event type. `charge.succeeded` is the event that means the buyer
    # actually paid; do NOT fulfill orders on `charge.failed`. Session IDs
    # are deep-link tokens — keep them out of general application logs and only
    # surface in systems with the same trust boundary as the API key itself.
    #
    # ⚠️ Fulfil from `charge.*`, not `session.succeeded`. `session.succeeded` can
    # be subscribed, but it is sent only for a payment on the checkout page Von
    # Payments hosts, and `charge.succeeded` is sent for that payment too: handle
    # one family only, or the order is fulfilled twice. `charge.*` covers every
    # payment path.
    try:
        data = event.data or {}
        session_id = data.get("session_id")
        order = ORDERS_BY_SESSION.get(session_id) if session_id else None
        if event.type == "charge.succeeded":
            if order is None or not isinstance(session_id, str):
                # Not a checkout this app started, or one it no longer holds (it
                # restarted, or freed the order long after its session expired).
                # Acknowledge: a retry cannot make the order appear. ⚠ The buyer
                # may have paid, so a person checks it: `sessions.get(session_id)`
                # returns the metadata you set (`order_id`), then they fulfil or
                # refund it.
                app.logger.warning(
                    "Webhook %s %s: no order for this session; nothing fulfilled. Check this payment by hand.",
                    event.type, event.id,
                )
            elif data.get("late_payment_auto_refunded") is True:
                # ⛔ A LATE payment that Von Payments already refunded in full:
                # it arrived after this checkout was closed as not paid, and the
                # buyer got the money back. Never fulfil on it, and leave the
                # order as it is: a payment the buyer made another way is a
                # different event.
                app.logger.warning(
                    "Order %s: a late payment was refunded automatically. Not fulfilled; order unchanged.",
                    order["order_id"],
                )
            else:
                # ⛔ Check what was paid against the order before fulfilling. A
                # payment for another amount or currency is not this order as
                # priced: hold it for a person. A figure the event leaves out is
                # read back from the API; one nobody can confirm is held too,
                # never assumed.
                amount, currency = _paid_figures(session_id, data.get("amount"), data.get("currency"))
                if not _paid_as_priced(order, amount, currency):
                    # ⛔ A paid order stays paid: a second payment for another
                    # amount is a possible double payment for a person to
                    # check, not a reason to undo the first one.
                    if order["status"] in ("pending", "failed"):
                        order["status"] = "needs_review"
                        app.logger.error(
                            "Order %s: paid %s %s, expected %s %s. Not fulfilled.",
                            order["order_id"], amount, currency,
                            order["amount"], order["currency"],
                        )
                    else:
                        app.logger.warning(
                            "Order %s is %s: another payment of %s %s arrived. "
                            "Order unchanged; check for a double payment by hand.",
                            order["order_id"], order["status"], amount, currency,
                        )
                elif _claim_paid(order):
                    # ⛔ The ORDER is marked paid once: a second event for an
                    # order already paid fulfils nothing. Replace this with your
                    # order-fulfillment logic (ship, send the receipt), queued
                    # in the same transaction that marks the order paid. Pass
                    # ``data["transaction_id"]`` to your fulfillment system but
                    # avoid logging it verbatim. ⚠ If fulfilment fails after the
                    # order is marked paid, put the order back to pending (or
                    # failed) in the same transaction, so the redelivery fulfils it.
                    app.logger.info("Order %s paid.", order["order_id"])
                else:
                    # The buyer may have paid twice: a person checks it.
                    app.logger.warning(
                        "Order %s: a payment arrived for an order that is %s. "
                        "Not fulfilled again; check it by hand.",
                        order["order_id"], order["status"],
                    )
        elif event.type == "charge.failed":
            # Payment did not complete — do not fulfill. ⛔ A failure never
            # undoes a payment: events arrive out of order, and a declined first
            # attempt can land after the payment that went through.
            if order is not None and order["status"] == "pending":
                order["status"] = "failed"
        elif event.type == "charge.late_payment_kept":
            # Late money that you kept: its automatic give-back failed, and Von
            # Payments recorded your decision to keep it. No money moves on this
            # event. Record it as kept against the payment (`payment_intent_id`),
            # for your books. An order still unpaid here was paid after all,
            # late: hold it for a person, who checks it and fulfils it. ⛔ Do NOT
            # refund it yourself, and do not treat it as a new sale. If you did
            # not mean to keep it, contact Von Payments. A paid order stays paid.
            # Finding the order by `session_id` is safe here: only a pending or
            # failed order changes, and a paid one is left alone. The SDK keys
            # this event by `payment_intent_id`.
            if order is not None and order["status"] in ("pending", "failed"):
                order["status"] = "needs_review"
                app.logger.warning(
                    "Order %s: a late payment for it was kept. Held for a person: record it and fulfil the order; do not refund it.",
                    order["order_id"],
                )
        # Unknown event types — accept the webhook (ack 200) but take no action.
    except Exception as e:  # noqa: BLE001 — any handler failure must be retried
        # OUR handler failed (a database write, an API read). Free the claim and
        # answer 500, so the sender retries and the retry runs the handler again.
        _release_event(event.id)
        app.logger.error("Webhook handler failed: %s", type(e).__name__)
        return jsonify({"error": "handler_failed"}), 500

    # Record the event as done only now, after it was processed without throwing.
    _finish_event(event.id)
    return jsonify({"received": True})


def _paid_figures(session_id: str, amount: Any, currency: Any) -> Tuple[Any, Any]:
    """The amount and currency a charge.succeeded paid.

    An event can leave either out (``None``); then the session is read back from
    the API with your key, and its figures stand in (a session is paid for its
    own amount). Raises when the read fails, so the delivery is answered 500 and
    retried.
    """
    if isinstance(amount, int) and isinstance(currency, str):
        return amount, currency
    session = checkout.sessions.get(session_id)
    return (
        amount if isinstance(amount, int) else session.amount,
        currency if isinstance(currency, str) else session.currency,
    )


def _paid_as_priced(order: Dict[str, Any], amount: Any, currency: Any) -> bool:
    """True only when the payment's amount and currency are both known and match the order."""
    if not isinstance(amount, int) or isinstance(amount, bool) or amount != order["amount"]:
        return False
    if not isinstance(currency, str) or currency.upper() != order["currency"]:
        return False
    return True


# Shown when a return cannot be matched to an order this server created for
# this browser. Neutral on purpose: it is NOT "payment failed" (the buyer may
# well have paid; the webhook settles that) and it offers no "pay again".
NOT_MATCHED_PAGE = (
    "<h1>We couldn't match this payment to an order started in this browser</h1>"
    "<p>If you paid, your order is safe and you will get a confirmation. "
    "You do not need to pay again.</p>"
)


@app.get("/success")
def success():
    params = dict(request.args)
    expected_mode = "test" if "_test_" in API_KEY else "live"

    # ⚠️ Match the return to an order YOUR server created, before anything
    # else. `confirm_return` answers "did this session succeed?" for ANY
    # session on your account. Without this check, a success URL copied from
    # another paid order of your shop (a cheap one, say) would show a success
    # page for this one. So start from the session this browser started (the
    # cookie set at /checkout) and its order record here, and hand both to
    # `confirm_return` below: `expected_session_id` refuses a return that names
    # any other session, and `expected_amount` + `expected_currency` refuse a
    # session paid for a different figure.
    checkout_ref = request.cookies.get(CHECKOUT_COOKIE, "")
    started_session_id = SESSION_BY_CHECKOUT_REF.get(checkout_ref, "") if checkout_ref else ""
    order = ORDERS_BY_SESSION.get(started_session_id) if started_session_id else None
    if order is None:
        return NOT_MATCHED_PAGE, 400

    # `confirm_return` verifies the signature AND confirms server-side that the
    # payment actually succeeded.
    #
    # ⚠️ Do NOT use `verify_return_signature` here and treat its True as proof
    # of payment. It proves the message is AUTHENTIC — a DECLINED payment is
    # signed just as authentically as an approved one. This page used to render
    # "Payment <status>" straight from the URL without gating on it, so
    # deliberately paying with a card you knew would decline still produced a
    # signature-valid page.
    #
    # The webhook handler above already had this guard; this one did not. Note
    # that it is the WEBHOOK that should trigger fulfilment — buyers close
    # laptops and never load this page.
    try:
        # ⚠️ NO secret argument, DELIBERATELY. Returns are signed with a
        # PLATFORM-WIDE secret that no merchant holds — holding it would let any
        # merchant forge any other merchant's confirmations. Passing a
        # per-merchant ``ss_*`` here buys a check that can only ever FAIL, and
        # gating the page on that failure renders "invalid signature" to a buyer
        # who just paid. ``signature_valid`` is ``None`` here (not checked); the
        # authenticated session read is what answers "did this buyer pay".
        outcome = checkout.sessions.confirm_return(
            params,
            expected_success_url=f"{APP_URL}/success",
            expected_key_mode=expected_mode,
            expected_session_id=started_session_id,
            expected_amount=order["amount"],
            expected_currency=order["currency"],
        )
    except API_ERRORS as e:
        # The lookup failed — we could not check. That is NOT "they did not
        # pay", so do not tell the buyer their payment failed.
        #
        # Log it. A revoked key or a rate-limit block would otherwise show every
        # buyer "please refresh in a moment" forever with nothing in your logs —
        # a permanent failure wearing the costume of a temporary one.
        app.logger.error("Return confirmation failed: %s", _error_name(e))
        return (
            "<h1>We could not confirm your payment just now</h1>"
            "<p>No action needed — if you were charged, your order is safe. "
            "Please refresh in a moment.</p>",
            503,
        )

    if outcome.paid:
        # Never freed from here on, even if its webhook is missing.
        order["seen_paid"] = True

    # Not this order's payment: the return names another session (or none), or
    # the session was for a different amount or currency. Checked before the
    # status, so a paid session for another figure never reads as paid here.
    if outcome.reason in ("missing_session", "session_mismatch", "amount_mismatch"):
        if outcome.reason == "amount_mismatch":
            app.logger.error(
                "Return for order %s: the session's amount does not match the "
                "order; not shown as paid.",
                order["order_id"],
            )
        return NOT_MATCHED_PAGE, 400

    # ⚠️ IN FLIGHT is not DECLINED. On the 3-D Secure path the buyer is returned
    # here BEFORE the charge settles, so this is the ordinary case there — not
    # an edge case. Telling this buyer their payment failed is how they end up
    # paying twice. Never a 402, never a retry affordance; the webhook settles it.
    if outcome.reason == "still_pending":
        return (
            "<h1>Confirming your payment…</h1>"
            "<p>Your bank is still finishing this off. You do not need to pay "
            "again — we'll email you as soon as it completes.</p>",
            200,
        )

    # ⚠️ RETURNED is not DECLINED. The buyer paid and the money went back, so this
    # is neither a failure nor a reason to offer "pay again". Do not fulfil.
    if outcome.reason == "refunded":
        return (
            "<h1>This payment was returned</h1>"
            "<p>The payment for this order went back to the buyer. There is nothing "
            "to pay. Contact us if this looks wrong.</p>",
            200,
        )

    if not outcome.paid:
        status = escape(outcome.status or "unknown")
        return f"<h1>Payment not completed</h1><p>Status: {status}</p>", 402

    # ⚠️ Displaying a confirmation is safe to repeat. FULFILLING is not — this
    # URL can be replayed, and the status keeps reading "succeeded" every time.
    # Before shipping goods, record which session IDs you have already fulfilled
    # and refuse to fulfil one twice. Fulfil from the webhook, not from here.
    order_id = escape(order["order_id"])
    session = escape(outcome.session_id or "")
    status = escape(outcome.status or "")

    # ⚠️ ``needs_review`` is still a payment, but hold the fulfilment and look
    # first. ``second_payment``: two payments on this session, so check both before
    # you ship or refund. ``refund_state_unknown``: the refund totals were not sent,
    # which is normal for a few moments after a payment and while a hold is open.
    if outcome.needs_review:
        app.logger.warning(
            "Return for order %s needs review: %s", order["order_id"], outcome.review_reason
        )
        return (
            "<h1>Payment received</h1>"
            "<p>We are checking this order and will email you. "
            "You do not need to pay again.</p>"
            f"<p>Order: {order_id}</p><p>Session: {session}</p>"
        )

    return (
        f"<h1>Payment {status}</h1>"
        f"<p>Order: {order_id}</p><p>Session: {session}</p>"
    )


@app.after_request
def security_headers(response: Response) -> Response:
    # Every response: no framing (a framed Pay button can be clicked by a buyer
    # who cannot see it), a content policy that allows nothing these pages do
    # not use (they load no script, style or image), no type guessing, and a
    # Referer that carries only the origin to another site. No ``form-action``:
    # the Pay form's answer redirects to the checkout page, and browsers check
    # that redirect against ``form-action`` too.
    response.headers["Content-Security-Policy"] = (
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    )
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    # The return URL carries the session id and the signed return query. Send
    # no Referer from that page, so a link or an asset on it cannot pass them on.
    if request.path == "/success":
        response.headers["Referrer-Policy"] = "no-referrer"
    return response


@app.get("/health")
def health():
    try:
        result = checkout.health()
    except API_ERRORS as e:
        app.logger.error("Health check failed: %s", _error_name(e))
        return jsonify({"status": "unreachable"}), 503
    return jsonify({"status": result.status, "latency_ms": result.latency_ms})


if __name__ == "__main__":
    app.run(port=int(os.environ.get("PORT", "5000")), debug=os.environ.get("FLASK_DEBUG", "false").lower() == "true")
