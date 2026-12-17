// Focused payment smoke test with a fake SSLCommerz gateway. Run: npm run test:payments
// Fake gateway implements init + validation endpoints; val_id formats:
//   VALID_<tranId>  VALIDATED_<tranId>  BADAMOUNT_<tranId>  anything else -> INVALID_TRANSACTION
import { MongoMemoryServer } from "mongodb-memory-server";
import { createServer } from "node:http";

const PORT = 5058;
const GW_PORT = 5059;
const BASE = `http://localhost:${PORT}`;
let failures = 0;
function check(label, condition, extra = "") {
  if (condition) console.log(`  PASS ${label}`);
  else { failures += 1; console.log(`  FAIL ${label} ${extra}`); }
}

// ---- fake SSLCommerz gateway ----
const sessions = new Map(); // tranId -> amount (string)
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${GW_PORT}`);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  const form = new URLSearchParams(raw);
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/gwprocess/v4/api.php") {
    const tranId = form.get("tran_id");
    const amount = form.get("total_amount");
    if (!tranId || !amount || form.get("store_id") !== "teststore") {
      return res.end(JSON.stringify({ status: "FAILED", failedreason: "bad init params" }));
    }
    sessions.set(tranId, amount);
    return res.end(JSON.stringify({
      status: "SUCCESS",
      GatewayPageURL: `http://localhost:${GW_PORT}/pay?tran_id=${tranId}`,
      sessionkey: `sess_${tranId}`,
    }));
  }
  if (url.pathname === "/validator/api/validationserverAPI.php") {
    const valId = url.searchParams.get("val_id") ?? "";
    let status = "INVALID_TRANSACTION";
    let tranId = "";
    let amount = "0.00";
    if (valId.startsWith("VALID_")) { status = "VALID"; tranId = valId.slice(6); }
    else if (valId.startsWith("VALIDATED_")) { status = "VALIDATED"; tranId = valId.slice(10); }
    else if (valId.startsWith("BADAMOUNT_")) { status = "VALID"; tranId = valId.slice(10); amount = "1.00"; }
    if (status !== "INVALID_TRANSACTION") {
      if (amount === "0.00") amount = sessions.get(tranId) ?? "0.00";
      return res.end(JSON.stringify({
        status, tran_id: tranId, val_id: valId, amount,
        currency: "BDT", currency_type: "BDT", bank_tran_id: `bank_${tranId}`,
        card_type: "VISA", tran_date: "2026-12-17 12:00:00",
      }));
    }
    return res.end(JSON.stringify({ status: "INVALID_TRANSACTION", tran_id: "", amount: "0.00" }));
  }
  res.statusCode = 404;
  return res.end(JSON.stringify({ error: "not found" }));
});
await new Promise((r) => gateway.listen(GW_PORT, r));

// ---- app request helper ----
async function request(path, { method = "GET", body, token, cookie, form = false, redirect = "follow" } = {}) {
  const headers = { Origin: "http://localhost:3000" };
  let payload;
  if (form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(body).toString();
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload, redirect });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* redirects have no body */ }
  const setCookies = res.headers.getSetCookie?.() ?? [];
  return { status: res.status, json, location: res.headers.get("location"), cookie: setCookies.map((c) => c.split(";")[0]).join("; ") };
}

const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("caterpro_payments_test");
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters!!";
process.env.BETTER_AUTH_URL = BASE;
process.env.CLIENT_URLS = "http://localhost:3000";
process.env.PORT = String(PORT);
process.env.SSLCOMMERZ_STORE_ID = "teststore";
process.env.SSLCOMMERZ_STORE_PASSWORD = "testpass";
process.env.SSLCOMMERZ_BASE_URL = `http://localhost:${GW_PORT}`;

let server;
try {
  const { connectDB, closeDB } = await import("../src/config/db.js");
  const { createAuth } = await import("../src/auth/auth.js");
  const { createApp } = await import("../src/app.js");
  const db = await connectDB();
  const auth = createAuth(db);
  server = createApp({ auth, db }).listen(PORT);
  await new Promise((r) => server.once("listening", r));

  async function makeUser(email, password, role) {
    await request("/api/auth/sign-up/email", { method: "POST", body: { name: email.split("@")[0], email, password } });
    if (role) await db.collection("user").updateOne({ email }, { $set: { role } });
    const signIn = await request("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
    const t = await request("/api/auth/token", { cookie: signIn.cookie });
    return t.json?.token;
  }
  const customerToken = await makeUser("cust@example.com", "customer-pass-1");
  const customer2Token = await makeUser("cust2@example.com", "customer-pass-2");
  const managerToken = await makeUser("mgr@example.com", "manager-pass-1", "manager");
  const adminToken = await makeUser("admin@example.com", "admin-pass-123", "admin");

  const cat = await request("/api/categories", { method: "POST", token: adminToken, body: { name: "Wedding Catering" } });
  const pkg = await request("/api/packages", {
    method: "POST", token: managerToken,
    body: {
      name: "Velvet Wedding Feast", description: "Grand menu", categoryId: cat.json?.category?.id,
      image: "https://img.example/feast.jpg", pricePerPerson: 500, minGuests: 100,
      menuItems: [{ name: "Beef Curry", foodCategory: "Main Course" }],
    },
  });
  const packageId = pkg.json?.package?.id;

  async function completedBooking(guests = 120) {
    const created = await request("/api/bookings", {
      method: "POST", token: customerToken,
      body: { packageId, eventType: "Wedding", eventDate: "2027-06-15", location: "Dhaka Hall", guests },
    });
    const id = created.json?.booking?.id;
    await request(`/api/bookings/${id}/accept`, { method: "PATCH", token: managerToken });
    for (const status of ["preparation", "in_progress", "completed"]) {
      await request(`/api/bookings/${id}/status`, { method: "PATCH", token: managerToken, body: { status } });
    }
    return id;
  }
  async function pendingBooking() {
    const created = await request("/api/bookings", {
      method: "POST", token: customerToken,
      body: { packageId, eventType: "Wedding", eventDate: "2027-06-15", location: "Dhaka Hall", guests: 100 },
    });
    return created.json?.booking?.id;
  }
  async function bookingPaymentStatus(id, token) {
    const res = await request(`/api/bookings/${id}`, { token });
    return res.json?.booking;
  }

  console.log("initiation guards");
  const pendingId = await pendingBooking();
  const early = await request(`/api/payments/initiate/${pendingId}`, { method: "POST", token: customerToken });
  check("cannot pay before completion (400)", early.status === 400, `got ${early.status}`);

  const booking1 = await completedBooking(120); // 60000
  const otherCust = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customer2Token });
  check("other customer cannot initiate (403)", otherCust.status === 403, `got ${otherCust.status}`);

  const init1 = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customerToken });
  check("initiate returns gateway URL + pending payment", init1.status === 201 && Boolean(init1.json?.gatewayUrl) && init1.json?.payment?.status === "pending" && init1.json?.payment?.amount === 60000, JSON.stringify(init1.json));
  const tran1 = init1.json?.payment?.tranId;

  console.log("forged / mismatched callbacks never mark paid");
  const forged = await request(`/api/payments/success`, {
    method: "POST", form: true, redirect: "manual",
    body: { val_id: "FORGED", tran_id: tran1 },
  });
  const afterForged = await bookingPaymentStatus(booking1, customerToken);
  check("forged success callback redirects to failed and does NOT mark paid", forged.location?.includes("status=failed") && afterForged?.paymentStatus !== "paid", `${forged.location} ${afterForged?.paymentStatus}`);

  const booking2 = await completedBooking(100); // 50000
  const init2 = await request(`/api/payments/initiate/${booking2}`, { method: "POST", token: customerToken });
  const tran2 = init2.json?.payment?.tranId;
  const badAmount = await request(`/api/payments/success`, {
    method: "POST", form: true, redirect: "manual",
    body: { val_id: `BADAMOUNT_${tran2}`, tran_id: tran2 },
  });
  const afterBadAmount = await bookingPaymentStatus(booking2, customerToken);
  check("amount-mismatched validation does NOT mark paid", badAmount.location?.includes("status=failed") && afterBadAmount?.paymentStatus !== "paid", `${badAmount.location}`);

  console.log("valid payment via success callback + duplicate prevention");
  // booking1's first attempt was failed by forged callback; pay again fresh.
  const init1b = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customerToken });
  const tran1b = init1b.json?.payment?.tranId;
  check("re-initiate after failure works with fresh tran_id", init1b.status === 201 && tran1b !== tran1, JSON.stringify(init1b.json));
  const success = await request(`/api/payments/success`, {
    method: "POST", form: true, redirect: "manual",
    body: { val_id: `VALID_${tran1b}`, tran_id: tran1b },
  });
  const paidBooking = await bookingPaymentStatus(booking1, customerToken);
  check("valid callback marks booking Paid + redirects paid", success.location?.includes("status=paid") && paidBooking?.paymentStatus === "paid", `${success.location}`);

  const duplicateInit = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customerToken });
  check("second initiate on paid booking rejected (400)", duplicateInit.status === 400, `got ${duplicateInit.status}`);

  const ipnAgain = await request(`/api/payments/ipn`, {
    method: "POST", form: true,
    body: { val_id: `VALIDATED_${tran1b}`, tran_id: tran1b },
  });
  const mineAfterDuplicate = await request(`/api/payments/mine`, { token: customerToken });
  const paidForBooking1 = mineAfterDuplicate.json?.payments?.filter((p) => p.bookingId === booking1 && p.status === "paid");
  check("repeat IPN idempotent — exactly one paid payment", ipnAgain.status === 200 && paidForBooking1?.length === 1, JSON.stringify(paidForBooking1));

  console.log("valid payment via IPN only");
  const init2b = await request(`/api/payments/initiate/${booking2}`, { method: "POST", token: customerToken });
  const tran2b = init2b.json?.payment?.tranId;
  const ipn = await request(`/api/payments/ipn`, {
    method: "POST", form: true,
    body: { val_id: `VALID_${tran2b}`, tran_id: tran2b },
  });
  const booking2After = await bookingPaymentStatus(booking2, customerToken);
  check("IPN alone marks booking Paid", ipn.status === 200 && booking2After?.paymentStatus === "paid", JSON.stringify(ipn.json));

  console.log("fail/cancel + retry");
  const booking3 = await completedBooking(100); // 50000
  const init3 = await request(`/api/payments/initiate/${booking3}`, { method: "POST", token: customerToken });
  const tran3 = init3.json?.payment?.tranId;
  const failCb = await request(`/api/payments/fail`, {
    method: "POST", form: true, redirect: "manual",
    body: { tran_id: tran3 },
  });
  const booking3AfterFail = await bookingPaymentStatus(booking3, customerToken);
  check("fail callback marks attempt failed, booking payable again", failCb.location?.includes("status=failed") && booking3AfterFail?.paymentStatus === "failed", `${failCb.location} ${booking3AfterFail?.paymentStatus}`);
  const init3b = await request(`/api/payments/initiate/${booking3}`, { method: "POST", token: customerToken });
  check("re-initiate after gateway failure works", init3b.status === 201, `got ${init3b.status}`);

  console.log("manager + admin views");
  const managerPayments = await request(`/api/manager/payments`, { token: managerToken });
  check("manager totalReceived = 110000 (60000+50000)", managerPayments.json?.totalReceived === 110000, JSON.stringify(managerPayments.json?.totalReceived));
  check("manager awaiting list includes unpaid completed booking3", managerPayments.json?.awaitingPayments?.some((b) => b.bookingId === booking3), JSON.stringify(managerPayments.json?.awaitingPayments));
  const adminTx = await request(`/api/admin/transactions?status=paid`, { token: adminToken });
  check("admin sees 2 paid transactions, revenue 110000", adminTx.json?.payments?.length === 2 && adminTx.json?.totalRevenue === 110000, JSON.stringify(adminTx.json?.totalRevenue));
  const customerAdminTx = await request(`/api/admin/transactions`, { token: customerToken });
  check("customer blocked from admin transactions (403)", customerAdminTx.status === 403, `got ${customerAdminTx.status}`);

  await closeDB();
} catch (err) {
  failures += 1;
  console.error("Payments smoke crashed:", err);
} finally {
  if (server) await new Promise((r) => server.close(r));
  await new Promise((r) => gateway.close(r));
  await mongod.stop();
}
console.log(failures === 0 ? "\nALL PAYMENT SMOKE TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
