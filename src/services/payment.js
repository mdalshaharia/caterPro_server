// SSLCommerz gateway client — the only place that talks to the payment provider.
// Amounts, transaction ids and callback URLs are built server-side by the routes.

function gatewayConfig() {
  return {
    storeId: process.env.SSLCOMMERZ_STORE_ID,
    storePassword: process.env.SSLCOMMERZ_STORE_PASSWORD,
    baseUrl: (process.env.SSLCOMMERZ_BASE_URL || "https://sandbox.sslcommerz.com").replace(/\/$/, ""),
  };
}

export function isGatewayConfigured() {
  const { storeId, storePassword } = gatewayConfig();
  return Boolean(storeId && storePassword);
}

export async function initiateSslcommerzPayment({
  tranId,
  totalAmount,
  successUrl,
  failUrl,
  cancelUrl,
  ipnUrl,
  customer,
  productName,
  bookingId,
}) {
  const { storeId, storePassword, baseUrl } = gatewayConfig();
  const body = new URLSearchParams({
    store_id: storeId,
    store_passwd: storePassword,
    total_amount: Number(totalAmount).toFixed(2),
    currency: "BDT",
    tran_id: tranId,
    product_category: "Catering Service",
    product_name: String(productName).slice(0, 255),
    product_profile: "general",
    shipping_method: "NO",
    num_of_item: "1",
    emi_option: "0",
    success_url: successUrl,
    fail_url: failUrl,
    cancel_url: cancelUrl,
    ipn_url: ipnUrl,
    cus_name: customer.name || "CaterPro Customer",
    cus_email: customer.email || "customer@example.com",
    cus_add1: customer.address || "Dhaka",
    cus_city: "Dhaka",
    cus_country: "Bangladesh",
    cus_phone: customer.phone || "01700000000",
    cus_postcode: "1000",
    value_a: bookingId,
  });

  const res = await fetch(`${baseUrl}/gwprocess/v4/api.php`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.status !== "SUCCESS" || !data.GatewayPageURL) {
    throw new Error(data?.failedreason || `Payment gateway initiation failed (${res.status})`);
  }
  return { gatewayUrl: data.GatewayPageURL, sessionkey: data.sessionkey ?? null };
}

export async function validateSslcommerzPayment(valId) {
  const { storeId, storePassword, baseUrl } = gatewayConfig();
  const params = new URLSearchParams({
    val_id: valId,
    store_id: storeId,
    store_passwd: storePassword,
    format: "json",
    v: "1",
  });
  const res = await fetch(`${baseUrl}/validator/api/validationserverAPI.php?${params}`, {
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error(`Payment validation failed (${res.status})`);
  }
  return data;
}
