import { NextResponse, type NextRequest } from "next/server";
import { nextWithContentSecurityPolicy } from "./lib/csp";

/**
 * Sign-in for the platform's own side of this sample: the tenant list, each
 * tenant's customer page and `/api/charge`, which starts a checkout on any
 * tenant's API key.
 *
 * The buyer's side stays open: the return page
 * (`/tenants/<id>/confirm`) and the webhook receiver (`/api/webhooks`, which
 * checks each tenant's signature).
 *
 * How it works:
 *   - ADMIN_TOKEN set: every request here needs HTTP Basic auth whose password
 *     is ADMIN_TOKEN. Sign in with the user name `admin`: it is the only user
 *     TENANT_ACCESS (lib/access.ts) lists, so any other user name gets past
 *     the password but is refused (403) for every tenant. The browser asks
 *     once and then sends it on every page load and form post.
 *   - ADMIN_TOKEN not set and NODE_ENV=production (`next start`, or a
 *     production deploy): every request here is refused with 403. The routes
 *     are never left open by a missing setting.
 *   - ADMIN_TOKEN not set otherwise (`npm run dev`): open, for local testing.
 *   - ADMIN_TOKEN shorter than 32 characters: refused with 403, in every mode.
 *   - 10 wrong passwords from one address in 15 minutes: that address gets 429
 *     until the 15 minutes end (see clientAddress for where the address comes
 *     from).
 *   - A request that changes something (anything but GET / HEAD) must also come
 *     from this site's own pages. The browser re-sends the Basic password on
 *     its own, so without this check another web site could make a signed-in
 *     staff member's browser start checkouts (cross-site request forgery).
 *
 * This is a stand-in. A real platform uses its own sign-in and also checks
 * that the signed-in user may act for the tenant in the request.
 */
export function proxy(req: NextRequest): NextResponse {
  const refused = isBuyerPath(req.nextUrl.pathname) ? undefined : signInRefusal(req);
  if (refused !== undefined) return refused;
  // Every page that gets through carries a Content Security Policy with a
  // fresh nonce (lib/csp.ts says why it cannot be a fixed header).
  return nextWithContentSecurityPolicy(req);
}

/**
 * The buyer's paths: each tenant's return page (`/tenants/<id>/confirm`) and
 * the webhook receiver (`/api/webhooks`, which checks each tenant's
 * signature). They need no sign-in. Every other path does, so a page or route
 * you add later is closed until you decide otherwise; to open a new
 * buyer-facing path, add it here.
 */
const BUYER_PATH = /^\/(?:tenants\/[^/]+\/confirm|api\/webhooks)(?:\/|$)/;

function isBuyerPath(pathname: string): boolean {
  return BUYER_PATH.test(pathname);
}

/** Why this request may not reach the merchant's side, as the response to send; undefined when it may. */
function signInRefusal(req: NextRequest): NextResponse | undefined {
  const token = process.env.ADMIN_TOKEN?.trim();
  if (!token) {
    if (process.env.NODE_ENV === "production") {
      return new NextResponse(
        "ADMIN_TOKEN is not set. The platform pages and /api/charge are closed until it is.",
        { status: 403 },
      );
    }
    return undefined;
  }
  if (token.length < MIN_ADMIN_TOKEN_LENGTH) {
    return new NextResponse(
      `ADMIN_TOKEN is shorter than ${MIN_ADMIN_TOKEN_LENGTH} characters. These pages are closed until it is longer.`,
      { status: 403 },
    );
  }

  if (!fromThisSite(req)) {
    return new NextResponse("Cross-site request refused.", { status: 403 });
  }
  const address = clientAddress(req);
  const now = Date.now();
  if (tooManyFailedSignIns(address, now)) {
    return new NextResponse("Too many wrong passwords. Try again later.", {
      status: 429,
      headers: { "Retry-After": String(Math.ceil(FAILED_SIGN_IN_WINDOW_MS / 1000)) },
    });
  }
  if (!sameText(basicAuthPassword(req), token)) {
    // A request with no password at all is a browser's first visit, before it
    // asks: not a failed attempt.
    if (req.headers.has("authorization")) recordFailedSignIn(address, now);
    return new NextResponse("Sign in required.", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="Platform", charset="UTF-8"' },
    });
  }
  return undefined;
}

export const config = {
  // Every path except Next.js's static files and image optimizer
  // (`/_next/static/…`, `/_next/image`) and the favicon. The proxy decides
  // inside which paths need a sign-in (BUYER_PATH); it runs on the buyer's
  // paths too, to put the Content Security Policy on them.
  matcher: ["/((?!_next/static/|_next/image$|favicon\\.ico$).*)"],
};

/**
 * Did this request come from this site's own pages? GET and HEAD always pass
 * (they change nothing). Otherwise the browser's `Sec-Fetch-Site` header must
 * say `same-origin` (or `none`: typed in the address bar), or, for a browser
 * that does not send it, the `Origin` header must be this site. A request
 * with neither header did not come from a browser (curl, a script): it cannot
 * be a forged browser request, and it still needs the password.
 */
function fromThisSite(req: NextRequest): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const site = req.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none";
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  try {
    return new URL(origin).host === req.nextUrl.host;
  } catch {
    return false;
  }
}

/** The password from an `Authorization: Basic …` header, or "" when absent or malformed. */
function basicAuthPassword(req: NextRequest): string {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!match) return "";
  try {
    // atob gives one character per byte; decode those bytes as UTF-8 so a
    // token with non-ASCII characters compares correctly.
    const bytes = Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0));
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const colon = decoded.indexOf(":");
    return colon === -1 ? "" : decoded.slice(colon + 1);
  } catch {
    return "";
  }
}

/**
 * The shortest ADMIN_TOKEN accepted. A short password can be guessed by trying
 * many; 32 random characters cannot. A shorter one keeps these pages closed.
 */
const MIN_ADMIN_TOKEN_LENGTH = 32;

/**
 * Wrong passwords allowed from one address in FAILED_SIGN_IN_WINDOW_MS. After
 * that, the address gets 429 until the window ends. In memory, per process,
 * and at most FAILED_SIGN_IN_ADDRESS_CAP addresses (the oldest is forgotten).
 */
const MAX_FAILED_SIGN_INS = 10;
const FAILED_SIGN_IN_WINDOW_MS = 15 * 60 * 1000;
const FAILED_SIGN_IN_ADDRESS_CAP = 10_000;
const signInHolder = globalThis as typeof globalThis & {
  __vonpaySampleFailedSignIns?: Map<string, { since: number; count: number }>;
};
const failedSignIns = (signInHolder.__vonpaySampleFailedSignIns ??= new Map<string, { since: number; count: number }>());

/**
 * The caller's address: the first one in `X-Forwarded-For`. ⚠ Trust it only
 * behind a proxy that sets this header itself (Vercel does). Elsewhere the
 * caller can write any address there, so set your proxy to overwrite it.
 * Without the header, every caller shares one count.
 */
function clientAddress(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

/** True when this address has used up its wrong passwords for the current window. */
function tooManyFailedSignIns(address: string, now: number): boolean {
  const entry = failedSignIns.get(address);
  if (entry === undefined) return false;
  if (now - entry.since >= FAILED_SIGN_IN_WINDOW_MS) {
    failedSignIns.delete(address);
    return false;
  }
  return entry.count >= MAX_FAILED_SIGN_INS;
}

/** Count one wrong password from this address. */
function recordFailedSignIn(address: string, now: number): void {
  const entry = failedSignIns.get(address);
  if (entry !== undefined && now - entry.since < FAILED_SIGN_IN_WINDOW_MS) {
    entry.count += 1;
    return;
  }
  failedSignIns.delete(address);
  if (failedSignIns.size >= FAILED_SIGN_IN_ADDRESS_CAP) {
    // Forget the oldest address (a Map iterates in insertion order).
    const oldest = failedSignIns.keys().next().value;
    if (oldest !== undefined) failedSignIns.delete(oldest);
  }
  failedSignIns.set(address, { since: now, count: 1 });
}

/** Compare without stopping at the first different character, so timing does not reveal the token. */
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
