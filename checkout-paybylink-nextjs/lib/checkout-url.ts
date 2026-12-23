/**
 * The hosted checkout's address. A checkout URL is sent to a buyer only when
 * it is https on this host: an address anywhere else is refused, not followed.
 */
export const HOSTED_CHECKOUT_HOST = "checkout.vonpay.com";

/** True when `value` is an https URL on the hosted checkout's host, with no user name or password in it. */
export function isHostedCheckoutUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" && url.host === HOSTED_CHECKOUT_HOST && url.username === "" && url.password === ""
  );
}
