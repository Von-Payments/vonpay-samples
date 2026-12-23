/**
 * This app's own public address, from APP_URL: the buyer comes back to it
 * after paying (`successUrl`), and the return page checks that the return
 * landed on it. Server code reads it; the browser never needs it. In
 * production set it to your real https address.
 */
export function appUrl(): string {
  // The setting's old name. Say so, rather than send every buyer back to the
  // localhost default below.
  if (process.env.NEXT_PUBLIC_BASE_URL !== undefined && process.env.APP_URL === undefined) {
    throw new Error("NEXT_PUBLIC_BASE_URL was renamed to APP_URL. Rename it in .env.local.");
  }
  return process.env.APP_URL ?? "http://localhost:3000";
}
