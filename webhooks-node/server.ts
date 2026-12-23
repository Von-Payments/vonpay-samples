/**
 * Von Payments — webhook receiver sample. Reads the settings and starts the
 * app; the route and its handlers live in app.ts.
 */
import { VonPayCheckout } from "@vonpay/checkout-node";
import { createApp } from "./app.js";

const port = parseInt(process.env.PORT ?? "3000", 10);

const apiKey = process.env.VON_PAY_SECRET_KEY;
if (!apiKey) {
  console.error(
    "VON_PAY_SECRET_KEY is required. Copy .env.example to .env and fill it in.",
  );
  process.exit(1);
}

// Per-endpoint webhook signing secret (whsec_…), shown ONCE when you create the
// webhook endpoint in the dashboard. This is NOT your API key — verifying with
// the API key will fail against real deliveries. The SDK's constructEvent keys
// the HMAC off this secret.
// Refused when missing or still the .env.example placeholder: verifying against
// an empty or published value would accept a forged delivery.
const webhookSecret = process.env.VON_PAY_WEBHOOK_SECRET?.trim();
if (!webhookSecret || webhookSecret === "whsec_your_endpoint_signing_secret") {
  console.error(
    "VON_PAY_WEBHOOK_SECRET is required (whsec_…). Copy .env.example to .env and fill it in.",
  );
  process.exit(1);
}

const vonpay = new VonPayCheckout(apiKey);

createApp({ vonpay, webhookSecret }).listen(port, () => {
  console.log({
    level: "info",
    msg: "server_started",
    url: `http://localhost:${port}`,
    webhookRoute: "/webhooks/vonpay",
  });
});
