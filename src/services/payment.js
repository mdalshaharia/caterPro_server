// Stripe gateway client — the only place that talks to the payment provider.
// Amounts, transaction ids and return URLs are built server-side by the routes.
// Uses the Stripe REST API directly (form-encoded) so the base URL can be
// pointed at a local fake in tests (STRIPE_API_BASE_URL).
import { createHmac, timingSafeEqual } from "node:crypto";

function apiBaseUrl() {
  return (process.env.STRIPE_API_BASE_URL || "https://api.stripe.com").replace(/\/$/, "");
}

export function isGatewayConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

export function isWebhookConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET);
}

async function stripeFetch(path, { method = "POST", params } = {}) {
  const res = await fetch(`${apiBaseUrl()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params ? new URLSearchParams(params).toString() : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error(data?.error?.message || `Stripe request failed (${res.status})`);
  }
  return data;
}

// Creates a Checkout Session for a single catering payment.
// Amounts are integer poisha (BDT smallest unit = amount * 100).
export async function initiateStripePayment({
  tranId,
  totalAmount,
  successUrl,
  cancelUrl,
  customerEmail,
  productName,
  bookingId,
  paymentId,
}) {
  const session = await stripeFetch("/v1/checkout/sessions", {
    params: {
      mode: "payment",
      "payment_method_types[]": "card",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "bdt",
      "line_items[0][price_data][unit_amount]": String(Math.round(Number(totalAmount) * 100)),
      "line_items[0][price_data][product_data][name]": String(productName).slice(0, 250),
      success_url: successUrl,
      cancel_url: cancelUrl,
      ...(customerEmail ? { customer_email: customerEmail } : {}),
      "metadata[tran_id]": tranId,
      "metadata[booking_id]": String(bookingId),
      "metadata[payment_id]": String(paymentId),
      "payment_intent_data[metadata][tran_id]": tranId,
      "payment_intent_data[metadata][booking_id]": String(bookingId),
    },
  });
  if (!session.url || !session.id) {
    throw new Error("Stripe did not return a checkout session URL");
  }
  return { gatewayUrl: session.url, sessionId: session.id };
}

// Refunds a settled PaymentIntent in full (admin action; PRD refunded status).
export async function refundStripePayment(paymentIntentId) {
  return stripeFetch("/v1/refunds", {
    params: { payment_intent: String(paymentIntentId) },
  });
}

export async function retrieveStripeSession(sessionId) {
  return stripeFetch(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent`, {
    method: "GET",
  });
}

// Verifies a Stripe webhook signature (HMAC-SHA256 over "<timestamp>.<body>",
// scheme v1, 5-minute tolerance) and returns the parsed event.
export function constructStripeEvent(rawBody, signatureHeader) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error("Stripe webhook secret is not configured");
  const payload = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");

  const parts = Object.fromEntries(
    String(signatureHeader || "")
      .split(",")
      .map((part) => {
        const idx = part.indexOf("=");
        return [part.slice(0, idx), part.slice(idx + 1)];
      })
      .filter(([key]) => key),
  );
  const timestamp = Number(parts.t);
  const signature = parts.v1;
  if (!Number.isFinite(timestamp) || !signature) {
    throw new Error("Invalid Stripe webhook signature header");
  }
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) {
    throw new Error("Stripe webhook timestamp outside tolerance");
  }
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  const expectedBuf = Buffer.from(expected);
  const actualBuf = Buffer.from(signature);
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error("Stripe webhook signature mismatch");
  }
  return JSON.parse(payload);
}
