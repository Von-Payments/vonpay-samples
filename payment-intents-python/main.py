"""
Server-side payment intent flow — auth -> capture -> partial refund -> idempotency replay.

Demonstrates the manual-capture lifecycle for the Vonpay Checkout API:
  1. Create a manual-capture intent (authorizes funds, does not settle) on a
     saved card, with the buyer it was saved for and a return URL.
  2. Capture the full authorized amount, then wait until the payment reads
     ``succeeded`` (a capture can first read ``captured``: still pending at the
     processor, and it can still fail).
  3. Issue a partial refund — only once the payment has succeeded.
  4. Replay step 1 with the same Idempotency-Key — server returns the
     original intent, not a duplicate.

Every call goes through the SDK: ``payment_intents.create``,
``payment_intents.capture``, and ``refunds.create`` are all native methods.
The SDK handles auth, the ``Von-Pay-Version`` header, idempotency, and retries.
"""

from __future__ import annotations

import os
import sys
import time
import uuid

from dotenv import load_dotenv
from vonpay.checkout import (
    PaymentIntent,
    PaymentMethodRef,
    Refund,
    VonPayCheckout,
    VonPayError,
)

load_dotenv()

SECRET_KEY = os.environ.get("VON_PAY_SECRET_KEY")
if not SECRET_KEY:
    print(
        "VON_PAY_SECRET_KEY is required. Copy .env.example to .env and paste your sandbox key.",
        file=sys.stderr,
    )
    sys.exit(2)

# The API host. The SDK targets production by default; a ``vp_sk_test_*`` key
# runs in sandbox mode there.
API_BASE_URL = (
    os.environ.get("VON_PAY_BASE_URL", "").rstrip("/")
    or "https://checkout.vonpay.com"
)

# Where the buyer's bank sends the buyer back if it asks for a 3-D Secure
# check. A card payment can pause for one at any time (a sandbox runs it on
# every card payment), so always send it. Point it at a page on YOUR site that
# reads the payment from the API. A live key needs an https address; a test key
# also takes http://localhost.
RETURN_URL = (
    os.environ.get("VON_PAY_RETURN_URL", "").strip()
    or "http://localhost:3000/payment-return"
)

# The saved card to charge (``vp_pmt_test_*`` on a test key). Nothing is made
# up for you in test mode: a test key runs on your sandbox account's payment
# provider test environment, exactly like live. Without a card, some providers
# refuse the create (``payment_method_required``) and others return
# ``requires_payment_method`` for a front end to complete, so the script stops
# before capture. To run the whole flow, save a card first with
# ``tokens.create`` and put its token here.
PAYMENT_METHOD_ID = os.environ.get("VON_PAY_PAYMENT_METHOD", "").strip() or None
PAYMENT_METHOD = PaymentMethodRef(id=PAYMENT_METHOD_ID) if PAYMENT_METHOD_ID else None

# The buyer that card was saved for (the ``buyer_id`` you passed to
# ``tokens.create``). Sent on every charge of a saved card: the API answers 404
# ``payment_method_not_found`` when the card was saved for someone else, which is
# what stops a stored card being billed to the wrong customer. In a real app
# both come from YOUR records for the customer, never from a request.
BUYER_ID = os.environ.get("VON_PAY_BUYER_ID", "").strip() or None
if PAYMENT_METHOD_ID and not BUYER_ID:
    print(
        "VON_PAY_BUYER_ID is required with VON_PAY_PAYMENT_METHOD: set it to the buyer_id the card was saved for.",
        file=sys.stderr,
    )
    sys.exit(2)

# How long step 2 waits for a capture to settle: a few reads, a short pause
# between them. Past that, the script stops without refunding.
SETTLE_READS = 10
SETTLE_PAUSE_SECONDS = 2.0

vonpay = VonPayCheckout(SECRET_KEY, base_url=API_BASE_URL)


def log_error(label: str, err: BaseException) -> None:
    """Print a structured one-liner for a ``VonPayError`` or any other throw.

    ``VonPayError`` exposes ``code`` / ``status`` / ``request_id`` on every
    error, plus ``current_status`` / ``reject_reason`` on ``422
    invalid_transition`` responses from the lifecycle endpoints (capture /
    void / refund) — read those to branch without a follow-up retrieve.
    """
    if isinstance(err, VonPayError):
        print(
            f"[{label}] VonPayError",
            {
                "code": err.code,
                "status": err.status,
                "request_id": err.request_id,
                "current_status": err.current_status,
                "reject_reason": err.reject_reason,
                "message": str(err),
            },
            file=sys.stderr,
        )
        return
    print(
        f"[{label}] {type(err).__name__}",
        {"message": str(err)},
        file=sys.stderr,
    )


def main() -> None:
    # A random UUID (as the Node sample uses), so two simultaneous runs against
    # the same merchant never collide on the idempotency keys.
    run_id = str(uuid.uuid4())
    create_key = f"pi-create-{run_id}"
    capture_key = f"pi-capture-{run_id}"
    refund_key = f"pi-refund-{run_id}"

    print("payment-intents-python sample", {"base_url": API_BASE_URL, "run_id": run_id})

    # One function for the create: the replay in step 4 must send the same body
    # with the same key.
    def create_intent() -> PaymentIntent:
        return vonpay.payment_intents.create(
            amount=2500,
            currency="USD",
            capture_method="manual",
            payment_method=PAYMENT_METHOD,
            buyer_id=BUYER_ID if PAYMENT_METHOD else None,
            return_url=RETURN_URL,
            metadata={"sample": "payment-intents-python", "run_id": run_id},
            idempotency_key=create_key,
        )

    # 1. Create the manual-capture intent.
    intent: PaymentIntent
    try:
        intent = create_intent()
        print(
            "created",
            {
                "id": intent.id,
                "status": intent.status,
                "capture_method": intent.capture_method,
                "amount": intent.amount,
                "currency": intent.currency,
            },
        )
    except VonPayError as err:
        log_error("create", err)
        sys.exit(1)

    # The bank wants a 3-D Secure check. A script cannot show it: in a web app
    # you redirect the buyer's browser to this link.
    # ⚠ The link is sensitive: whoever opens it can answer the bank's check for
    # this payment. Print it only on your own machine; never log it in a web app.
    if intent.status == "requires_action" and intent.next_action:
        if intent.next_action.get("type") == "redirect_to_url":
            print(
                "the bank asked for a 3-D Secure check — open this link in a browser, then read the payment."
                " The link is sensitive: do not share it or keep it in logs",
                {"id": intent.id, "challenge_url": intent.next_action["redirect_to_url"]["url"]},
                file=sys.stderr,
            )
            sys.exit(1)

    # The capture endpoint requires `authorized`. If the create returned
    # anything else (a decline, `requires_payment_method` because no card was
    # given, `processing` while the processor decides), bail cleanly so the
    # operator can inspect rather than chasing a 422.
    if intent.status != "authorized":
        print(
            "create did not return authorized — aborting before capture",
            {
                "id": intent.id,
                "status": intent.status,
                "decline_code": intent.decline_code,
            },
            file=sys.stderr,
        )
        sys.exit(1)

    # 2. Capture the full authorized amount. Omitting amount_to_capture
    # captures the full authorized total.
    captured: PaymentIntent
    try:
        captured = vonpay.payment_intents.capture(
            intent.id,
            idempotency_key=capture_key,
        )
        print(
            "captured",
            {
                "id": captured.id,
                "status": captured.status,
                "amount": captured.amount,
            },
        )
    except VonPayError as err:
        log_error("capture", err)
        sys.exit(1)

    # Refund only money that was taken. `captured` means the capture was sent
    # and the processor has not confirmed it: it can still fail, and there is
    # nothing to refund yet. Read the payment until it settles. A real app
    # waits for the payment_intent.succeeded webhook instead of reading in a
    # loop.
    status = captured.status
    reads = 0
    while status == "captured" and reads < SETTLE_READS:
        reads += 1
        time.sleep(SETTLE_PAUSE_SECONDS)
        try:
            status = vonpay.payment_intents.retrieve(intent.id).status
        except VonPayError as err:
            log_error("retrieve", err)
            sys.exit(1)
    if status != "succeeded":
        print(
            "payment has not succeeded — not refunding",
            {"id": intent.id, "status": status},
            file=sys.stderr,
        )
        sys.exit(1)

    # 3. Partial refund — refund 500 of the 2500 captured.
    refund: Refund
    try:
        refund = vonpay.refunds.create(
            payment_intent=intent.id,
            amount=500,
            reason="customer_requested",
            idempotency_key=refund_key,
        )
        print(
            "refunded",
            {
                "id": refund.id,
                "payment_intent": refund.payment_intent,
                "amount": refund.amount,
                "status": refund.status,
            },
        )
    except VonPayError as err:
        log_error("refund", err)
        sys.exit(1)

    # 4. Replay create with the same Idempotency-Key. Server should return
    # the original intent verbatim — same id, no second authorization.
    try:
        replay = create_intent()
    except VonPayError as err:
        log_error("idempotency-replay", err)
        sys.exit(1)

    replay_matched = replay.id == intent.id
    print(
        "idempotency-replay",
        {
            "replayed_id": replay.id,
            "original_id": intent.id,
            "matched": replay_matched,
        },
    )
    if not replay_matched:
        print(
            "idempotency replay did not return the original intent — investigate",
            file=sys.stderr,
        )
        sys.exit(1)

    print("done")


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # noqa: BLE001 — top-level safety net
        log_error("main", err)
        sys.exit(1)
