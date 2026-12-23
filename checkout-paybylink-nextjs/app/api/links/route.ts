import { NextRequest, NextResponse } from "next/server";
import { VonPayCheckout, minorUnitDigits } from "@vonpay/checkout-node";
import { appUrl } from "@/lib/app-url";
import { formatMinorAmount } from "@/lib/money";
import { hasRoomForLink, saveLink, listLinks, type PayLink } from "@/lib/storage";

const vonpay = new VonPayCheckout({
  apiKey: process.env.VON_PAY_SECRET_KEY!,
  // Wire your error reporting here. SDK calls this synchronously on
  // sessions.* failures, constructEvent verification failures, and final-
  // retry network errors. Never phones home; passing nothing preserves
  // pre-0.2.0 behavior. See https://docs.vonpay.com/sdks/node-sdk#error-reporting
  // errorReporter: (err, ctx) => {
  //   Sentry.captureException(err, { tags: { sdk: "vonpay-node", method: ctx.method }, contexts: { vonpay: ctx } });
  // },
});

/**
 * The most one pay link may ask for, in MAJOR units, for each currency this
 * shop takes. A link for more is refused: an extra zero typed by mistake should
 * not reach a buyer, and whoever gets hold of the dashboard password cannot
 * make a link for any figure. A currency not listed here is refused. Set your
 * own currencies and figures.
 */
const MAX_LINK_AMOUNT: Readonly<Record<string, number>> = {
  USD: 10_000,
  EUR: 10_000,
  GBP: 10_000,
  CAD: 15_000,
  AUD: 15_000,
  JPY: 1_500_000,
};

// Auth: proxy.ts guards this route (ADMIN_TOKEN). In production it refuses
// every request until ADMIN_TOKEN is set: POST creates real sessions against
// your API key, and GET lists every link you've ever made. Replace it with
// your own sign-in before handing this to real merchants.
export async function POST(req: NextRequest) {
  let body: { amount?: number; currency?: string; description?: string };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    // Not JSON (or an empty body): the caller's mistake, so 400, not a 500.
    return NextResponse.json({ error: "the body must be JSON" }, { status: 400 });
  }
  if (body === null || typeof body !== "object") {
    return NextResponse.json({ error: "the body must be a JSON object" }, { status: 400 });
  }

  const amount = Number(body.amount);
  const currency = (body.currency ?? "USD").toUpperCase();
  const description = String(body.description ?? "").slice(0, 200);

  if (!Number.isInteger(amount) || amount <= 0) {
    return NextResponse.json({ error: "amount must be a positive integer (minor units)" }, { status: 400 });
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    return NextResponse.json({ error: "currency must be a 3-letter ISO code" }, { status: 400 });
  }
  // How many decimals the currency has, from the SDK (the API's own table:
  // JPY has 0, USD 2, KWD 3). A code with no known number is refused: the
  // amount in minor units could not be read the same way by both sides.
  const digits = minorUnitDigits(currency);
  if (digits === undefined) {
    return NextResponse.json({ error: `currency ${currency} has no known number of decimals` }, { status: 400 });
  }
  const maxMajor = Object.hasOwn(MAX_LINK_AMOUNT, currency) ? MAX_LINK_AMOUNT[currency] : undefined;
  if (maxMajor === undefined) {
    return NextResponse.json({ error: `currency ${currency} is not one this shop takes` }, { status: 400 });
  }
  const maxMinor = maxMajor * 10 ** digits;
  if (amount > maxMinor) {
    return NextResponse.json(
      { error: `amount is over the limit for one link (${formatMinorAmount(maxMinor, currency)})` },
      { status: 400 },
    );
  }
  if (!description) {
    return NextResponse.json({ error: "description is required" }, { status: 400 });
  }
  // At the cap, refuse a NEW link. Never drop an old one: a buyer may be paying it.
  if (!hasRoomForLink()) {
    return NextResponse.json({ error: "Too many pay links. Please try again later." }, { status: 503 });
  }

  const baseUrl = appUrl();
  const linkId = crypto.randomUUID();

  try {
    const session = await vonpay.sessions.create(
      {
        amount,
        currency,
        successUrl: `${baseUrl}/confirm`,
        // cancelUrl points at the dashboard (not the individual link) so a buyer
        // who bails still lands somewhere valid even if the server has restarted
        // and the in-memory store is gone.
        cancelUrl: `${baseUrl}/links`,
        lineItems: [{ name: description, quantity: 1, unitAmount: amount }],
      },
      // Key on YOUR link record's id. Here linkId is made per request, so this only dedupes the SDK's own retry; persist the link first and reuse its id to dedupe a resubmit.
      { idempotencyKey: `paylink:${linkId}` },
    );

    const link: PayLink = {
      id: linkId,
      sessionId: session.id,
      checkoutUrl: session.checkoutUrl,
      amount,
      currency,
      description,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: session.expiresAt,
    };
    saveLink(link);

    return NextResponse.json(link, { status: 201 });
  } catch (err) {
    // Log only the message — same hygiene as webhooks/route.ts: avoid
    // serializing the full error object, which in some structured loggers
    // could walk into the SDK client and surface the API key.
    console.error("pay-link create failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Failed to create pay link" }, { status: 500 });
  }
}

export async function GET() {
  // Strip `checkoutUrl` from the list projection — it's a bearer token that
  // should only appear on the single-link detail response.
  const links = listLinks().map(({ checkoutUrl, ...rest }) => rest);
  return NextResponse.json({ links });
}
