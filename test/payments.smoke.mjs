// Focused payment smoke test with a fake Stripe API. Run: npm run test:payments
// Fake implements Checkout Session creation/retrieval; tests simulate the
// customer paying via POST /simulate-pay/:id on the fake gateway.
import { MongoMemoryServer } from "mongodb-memory-server";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";

const PORT = 5058;
const GW_PORT = 5059;
const BASE = `http://localhost:${PORT}`;
let failures = 0;
function check(label, condition, extra = "") {
  if (condition) console.log(`  PASS ${label}`);
  else { failures += 1; console.log(`  FAIL ${label} ${extra}`); }
}

// ---- fake Stripe API ----
const sessions = new Map(); // sessionId -> session object
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${GW_PORT}`);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  res.setHeader("Content-Type", "application/json");

  if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
    const form = new URLSearchParams(raw);
    const tranId = form.get("metadata[tran_id]");
    const unitAmount = form.get("line_items[0][price_data][unit_amount]");
    if (!tranId || !unitAmount || req.headers.authorization !== "Bearer sk_test_fake") {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { message: "bad session params" } }));
    }
    const id = `cs_test_${tranId}`;
    const session = {
      id,
      url: `http://localhost:${GW_PORT}/pay/${id}`,
      amount_total: Number(unitAmount),
      currency: form.get("line_items[0][price_data][currency]"),
      payment_status: "unpaid",
      status: "open",
      payment_intent: null,
      payment_method_types: ["card"],
      metadata: {
        tran_id: tranId,
        booking_id: form.get("metadata[booking_id]"),
        payment_id: form.get("metadata[payment_id]"),
      },
    };
    sessions.set(id, session);
    return res.end(JSON.stringify(session));
  }

  const retrieve = url.pathname.match(/^\/v1\/checkout\/sessions\/(.+)$/);
  if (req.method === "GET" && retrieve) {
    const session = sessions.get(retrieve[1]);
    if (!session) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: { message: "No such checkout session" } }));
    }
    return res.end(JSON.stringify(session));
  }

  const simulate = url.pathname.match(/^\/simulate-pay\/(.+)$/);
  if (req.method === "POST" && simulate) {
    const session = sessions.get(simulate[1]);
    if (!session) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "unknown session" }));
    }
    const body = JSON.parse(raw || "{}");
    if (body.mode === "badamount") session.amount_total = 100;
    else {
      session.payment_status = "paid";
      session.status = "complete";
      session.payment_intent = `pi_${session.id}`;
    }
    return res.end(JSON.stringify(session));
  }

  res.statusCode = 404;
  return res.end(JSON.stringify({ error: "not found" }));
});
await new Promise((r) => gateway.listen(GW_PORT, r));

// ---- app request helper ----
async function request(path, { method = "GET", body, token, cookie, redirect = "follow", rawBody, headers: extraHeaders } = {}) {
  const headers = { Origin: "http://localhost:3000", ...(extraHeaders ?? {}) };
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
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

function signWebhook(payloadObj, secret = "whsec_test123") {
  const payload = JSON.stringify(payloadObj);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
  return { rawBody: payload, signature: `t=${t},v1=${v1}` };
}

async function gatewayPost(path, body) {
  const res = await fetch(`http://localhost:${GW_PORT}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("caterpro_payments_test");
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters!!";
process.env.BETTER_AUTH_URL = BASE;
process.env.CLIENT_URLS = "http://localhost:3000";
process.env.PORT = String(PORT);
process.env.STRIPE_SECRET_KEY = "sk_test_fake";
process.env.STRIPE_PUBLISH_KEY = "pk_test_fake";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test123";
process.env.STRIPE_API_BASE_URL = `http://localhost:${GW_PORT}`;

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
  const sessionIdFor = (tranId) => `cs_test_${tranId}`;

  console.log("initiation guards");
  const pendingId = await pendingBooking();
  const early = await request(`/api/payments/initiate/${pendingId}`, { method: "POST", token: customerToken });
  check("cannot pay before completion (400)", early.status === 400, `got ${early.status}`);

  const booking1 = await completedBooking(120); // 60000
  const otherCust = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customer2Token });
  check("other customer cannot initiate (403)", otherCust.status === 403, `got ${otherCust.status}`);

  const init1 = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customerToken });
  check("initiate returns Stripe checkout URL + pending payment", init1.status === 201 && Boolean(init1.json?.gatewayUrl?.includes("/pay/cs_test_")) && init1.json?.payment?.status === "pending" && init1.json?.payment?.amount === 60000 && init1.json?.payment?.method === "stripe", JSON.stringify(init1.json));

  console.log("forged / mismatched callbacks never mark paid");
  const forged = await request(`/api/payments/success?session_id=cs_forged`, { redirect: "manual" });
  const afterForged = await bookingPaymentStatus(booking1, customerToken);
  check("forged success callback redirects to failed and does NOT mark paid", forged.location?.includes("status=failed") && afterForged?.paymentStatus !== "paid", `${forged.location} ${afterForged?.paymentStatus}`);

  const booking2 = await completedBooking(100); // 50000
  const init2 = await request(`/api/payments/initiate/${booking2}`, { method: "POST", token: customerToken });
  await gatewayPost(`/simulate-pay/${sessionIdFor(init2.json?.payment?.tranId)}`, { mode: "badamount" });
  const badAmount = await request(`/api/payments/success?session_id=${sessionIdFor(init2.json?.payment?.tranId)}`, { redirect: "manual" });
  const afterBadAmount = await bookingPaymentStatus(booking2, customerToken);
  check("amount-mismatched session does NOT mark paid", badAmount.location?.includes("status=failed") && afterBadAmount?.paymentStatus !== "paid", `${badAmount.location}`);

  console.log("valid payment via success return + duplicate prevention");
  const init1b = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customerToken });
  const tran1b = init1b.json?.payment?.tranId;
  check("re-initiate after failure works with fresh tran_id", init1b.status === 201 && tran1b !== init1.json?.payment?.tranId, JSON.stringify(init1b.json));

  await gatewayPost(`/simulate-pay/${sessionIdFor(tran1b)}`, { mode: "paid" });
  const success = await request(`/api/payments/success?session_id=${sessionIdFor(tran1b)}`, { redirect: "manual" });
  const paidBooking = await bookingPaymentStatus(booking1, customerToken);
  check("valid Stripe session marks booking Paid + redirects paid", success.location?.includes("status=paid") && paidBooking?.paymentStatus === "paid", `${success.location}`);

  const duplicateInit = await request(`/api/payments/initiate/${booking1}`, { method: "POST", token: customerToken });
  check("second initiate on paid booking rejected (400)", duplicateInit.status === 400, `got ${duplicateInit.status}`);

  console.log("webhook: repeat delivery idempotent, forged signature rejected");
  const paidSession = sessions.get(sessionIdFor(tran1b));
  const goodEvent = { type: "checkout.session.completed", data: { object: paidSession } };
  const { rawBody, signature } = signWebhook(goodEvent);
  const webhookAgain = await request(`/api/payments/webhook`, {
    method: "POST", rawBody,
    headers: { "Content-Type": "application/json", "stripe-signature": signature },
  });
  const mineAfterDuplicate = await request(`/api/payments/mine`, { token: customerToken });
  const paidForBooking1 = mineAfterDuplicate.json?.payments?.filter((p) => p.bookingId === booking1 && p.status === "paid");
  check("repeat webhook idempotent — exactly one paid payment", webhookAgain.status === 200 && paidForBooking1?.length === 1, JSON.stringify(paidForBooking1));

  console.log("valid payment via webhook only");
  const init2b = await request(`/api/payments/initiate/${booking2}`, { method: "POST", token: customerToken });
  const tran2b = init2b.json?.payment?.tranId;
  const booking2Session = sessions.get(sessionIdFor(tran2b));
  booking2Session.payment_status = "paid";
  booking2Session.status = "complete";
  booking2Session.payment_intent = `pi_${sessionIdFor(tran2b)}`;
  const signed2 = signWebhook({ type: "checkout.session.completed", data: { object: booking2Session } });
  const webhook2 = await request(`/api/payments/webhook`, {
    method: "POST", rawBody: signed2.rawBody,
    headers: { "Content-Type": "application/json", "stripe-signature": signed2.signature },
  });
  const booking2After = await bookingPaymentStatus(booking2, customerToken);
  check("signed webhook alone marks booking Paid", webhook2.status === 200 && booking2After?.paymentStatus === "paid", JSON.stringify(webhook2.json));

  const booking3 = await completedBooking(100); // 50000
  const init3 = await request(`/api/payments/initiate/${booking3}`, { method: "POST", token: customerToken });
  const forgedSig = signWebhook(
    { type: "checkout.session.completed", data: { object: sessions.get(sessionIdFor(init3.json?.payment?.tranId)) } },
    "whsec_wrong",
  );
  const forgedWebhook = await request(`/api/payments/webhook`, {
    method: "POST", rawBody: forgedSig.rawBody,
    headers: { "Content-Type": "application/json", "stripe-signature": forgedSig.signature },
  });
  const booking3AfterForged = await bookingPaymentStatus(booking3, customerToken);
  check("forged webhook signature rejected (400), booking not paid", forgedWebhook.status === 400 && booking3AfterForged?.paymentStatus !== "paid", `got ${forgedWebhook.status}`);

  console.log("cancel + retry");
  const cancelCb = await request(`/api/payments/cancel?session_id=${sessionIdFor(init3.json?.payment?.tranId)}`, { redirect: "manual" });
  const booking3AfterCancel = await bookingPaymentStatus(booking3, customerToken);
  check("cancel callback marks attempt failed, booking payable again", cancelCb.location?.includes("status=cancelled") && booking3AfterCancel?.paymentStatus === "failed", `${cancelCb.location} ${booking3AfterCancel?.paymentStatus}`);
  const init3b = await request(`/api/payments/initiate/${booking3}`, { method: "POST", token: customerToken });
  check("re-initiate after cancel works", init3b.status === 201, `got ${init3b.status}`);

  console.log("manager + admin views");
  const managerPayments = await request(`/api/manager/payments`, { token: managerToken });
  check("manager totalReceived = 110000 (60000+50000)", managerPayments.json?.totalReceived === 110000, JSON.stringify(managerPayments.json?.totalReceived));
  check("manager awaiting list includes unpaid completed booking3", managerPayments.json?.awaitingPayments?.some((b) => b.bookingId === booking3), JSON.stringify(managerPayments.json?.awaitingPayments));
  const mgrNotifs = await request(`/api/notifications/mine?limit=50`, { token: managerToken });
  check("manager notified payment_received + booking_requested", mgrNotifs.json?.notifications?.some((n) => n.type === "payment_received") && mgrNotifs.json?.notifications?.some((n) => n.type === "booking_requested"), JSON.stringify(mgrNotifs.json?.notifications?.map((n) => n.type)));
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
