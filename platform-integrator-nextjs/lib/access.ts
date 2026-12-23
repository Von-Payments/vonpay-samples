/**
 * Who may act for which tenant.
 *
 * ⛔ Signing in says WHO is asking, not which tenants they may act for. Each
 * tenant's checkouts run on that tenant's own API key, so a person who works
 * for one tenant must never start a checkout, or see the customers, of
 * another. Every route and page that acts for a tenant asks `assertMayActFor`
 * (or `mayActFor`) first, and the answer is NO unless TENANT_ACCESS says yes:
 * a user it does not list, or a tenant not listed for that user, is refused.
 *
 * A stand-in: replace TENANT_ACCESS with your own table (user → tenants), read
 * on the server, and `signedInUser` with your own sign-in.
 */
export const TENANT_ACCESS: Readonly<Record<string, readonly string[]>> = {
  // The one user of the stand-in sign-in in proxy.ts: the sample's operator,
  // who may act for the three demo tenants.
  admin: ["tenant_a", "tenant_b", "tenant_c"],
};

/** Thrown by `assertMayActFor` when the user may not act for the tenant. */
export class NotAllowedForTenantError extends Error {
  constructor() {
    super("The signed-in user may not act for this tenant.");
    this.name = "NotAllowedForTenantError";
  }
}

/** True only when TENANT_ACCESS lists `tenantId` for `user`. No user, or an unlisted one: false. */
export function mayActFor(user: string | null, tenantId: string): boolean {
  if (user === null || !Object.hasOwn(TENANT_ACCESS, user)) return false;
  return TENANT_ACCESS[user]!.includes(tenantId);
}

/** Throws NotAllowedForTenantError unless `user` may act for `tenantId`. */
export function assertMayActFor(user: string | null, tenantId: string): void {
  if (!mayActFor(user, tenantId)) throw new NotAllowedForTenantError();
}

/**
 * The signed-in user: the user name of the HTTP Basic sign-in that proxy.ts
 * accepted (it checked the password before this request got here). Null when
 * there is none.
 *
 * ⚠ The stand-in sign-in has ONE shared password, so the user name is
 * whatever the person typed with it. With your own sign-in, return the
 * signed-in account here: that is what makes the check above per person.
 *
 * With no ADMIN_TOKEN outside production (`npm run dev`), proxy.ts lets every
 * request in without a password: that is the local developer, `admin`.
 */
export function signedInUser(authorization: string | null): string | null {
  if (!process.env.ADMIN_TOKEN?.trim()) {
    return process.env.NODE_ENV === "production" ? null : "admin";
  }
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authorization ?? "");
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0));
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const colon = decoded.indexOf(":");
    return colon <= 0 ? null : decoded.slice(0, colon);
  } catch {
    return null;
  }
}
