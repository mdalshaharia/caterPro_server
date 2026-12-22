// Notifications + admin-actions smoke test (bucket A): booking accept/reject
// notifications, read/read-all/isolation, admin awaiting-payments, admin booking
// cancel, and admin refund against a fake Stripe refunds endpoint.
// Run: npm run test:notifications
import { MongoMemoryServer } from "mongodb-memory-server";
import { createServer } from "node:http";
import { ObjectId } from "mongodb";

const PORT = 5063;
const BASE = `http://localhost:${PORT}`;
const STRIPE_PORT = 5064;
let failures = 0;
function check(label, condition, extra = "") {
  if (condition) console.log(`  PASS ${label}`);
  else { failures += 1; console.log(`  FAIL ${label} ${extra}`); }
}

async function request(path, { method = "GET", body, token, cookie } = {}) {
  const headers = { Origin: "http://localhost:3000" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${path}`, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  const setCookies = res.headers.getSetCookie?.() ?? [];
  return { status: res.status, json, cookie: setCookies.map((c) => c.split(";")[0]).join("; ") };
}

// Fake Stripe: only the refunds endpoint is exercised here.
let refundCalls = 0;
const fakeStripe = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    if (req.method === "POST" && req.url === "/v1/checkout/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "cs_test_repay_1", object: "checkout.session", url: "https://checkout.stripe.com/test-repay" }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/refunds") {
      refundCalls += 1;
      const params = new URLSearchParams(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "re_test_refund_1", object: "refund", status: "succeeded", payment_intent: params.get("payment_intent") }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
});
await new Promise((r) => fakeStripe.listen(STRIPE_PORT, r));

const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("caterpro_notifications_test");
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters!!";
process.env.BETTER_AUTH_URL = BASE;
process.env.CLIENT_URLS = "http://localhost:3000";
process.env.PORT = String(PORT);
process.env.STRIPE_SECRET_KEY = "sk_test_fake";
process.env.STRIPE_API_BASE_URL = `http://localhost:${STRIPE_PORT}`;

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
    await request("/api/auth/sign-up/email", {
      method: "POST", body: { name: email.split("@")[0], email, password },
    });
    if (role) await db.collection("user").updateOne({ email }, { $set: { role } });
    const signIn = await request("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
    const t = await request("/api/auth/token", { cookie: signIn.cookie });
    return t.json?.token;
  }

  const customerToken = await makeUser("cust@example.com", "customer-pass-1");
  const customer2Token = await makeUser("cust2@example.com", "customer-pass-2");
  const managerToken = await makeUser("mgr@example.com", "manager-pass-1", "manager");
  const adminToken = await makeUser("admin@example.com", "admin-pass-123", "admin");
  check("tokens issued", Boolean(customerToken && managerToken && adminToken));

  const cat = await request("/api/categories", { method: "POST", token: adminToken, body: { name: "Wedding Catering" } });
  const categoryId = cat.json?.category?.id;
  const pkgRes = await request("/api/packages", {
    method: "POST", token: managerToken,
    body: {
      name: "Velvet Wedding Feast", description: "Grand menu", categoryId,
      image: "https://img.example/feast.jpg", pricePerPerson: 500, minGuests: 100,
      menuItems: [{ name: "Beef Curry", description: "Main", foodCategory: "Main Course" }],
    },
  });
  const packageId = pkgRes.json?.package?.id;
  check("package seeded", pkgRes.status === 201, JSON.stringify(pkgRes.json));

  async function makeBooking() {
    const res = await request("/api/bookings", {
      method: "POST", token: customerToken,
      body: {
        packageId, eventType: "Wedding", eventDate: "2099-06-15",
        location: "City Hall", guests: 100, specialInstructions: null,
      },
    });
    return res.json?.booking;
  }

  console.log("accept notification");
  const booking1 = await makeBooking();
  check("booking1 created pending", booking1?.status === "pending", JSON.stringify(booking1));
  const mgrMine1 = await request("/api/notifications/mine", { token: managerToken });
  const requestedNotif = mgrMine1.json?.notifications?.find((n) => n.type === "booking_requested");
  check("manager notified booking_requested (unread=1)", mgrMine1.json?.unreadCount === 1 && requestedNotif?.bookingId === booking1.id, JSON.stringify(mgrMine1.json));
  const accepted = await request(`/api/bookings/${booking1.id}/accept`, { method: "PATCH", token: managerToken });
  check("manager accepts booking1", accepted.status === 200 && accepted.json?.booking?.status === "confirmed", JSON.stringify(accepted.json));

  const mine1 = await request("/api/notifications/mine", { token: customerToken });
  const confirmedNotif = mine1.json?.notifications?.find((n) => n.type === "booking_confirmed");
  check("customer notified booking_confirmed (unread=1)", mine1.json?.unreadCount === 1 && confirmedNotif?.bookingId === booking1.id, JSON.stringify(mine1.json));

  const otherMine = await request("/api/notifications/mine", { token: customer2Token });
  check("other customer sees no notifications (isolation)", otherMine.json?.unreadCount === 0 && otherMine.json?.notifications?.length === 0, JSON.stringify(otherMine.json));

  const readOther = await request(`/api/notifications/${confirmedNotif.id}/read`, { method: "PATCH", token: customer2Token });
  check("cannot mark another user's notification read (404)", readOther.status === 404, `got ${readOther.status}`);

  const readOwn = await request(`/api/notifications/${confirmedNotif.id}/read`, { method: "PATCH", token: customerToken });
  const mineAfterRead = await request("/api/notifications/mine", { token: customerToken });
  check("mark own notification read", readOwn.status === 200 && readOwn.json?.notification?.read === true && mineAfterRead.json?.unreadCount === 0, JSON.stringify(readOwn.json));

  console.log("reject notification + read-all");
  const booking2 = await makeBooking();
  await request(`/api/bookings/${booking2.id}/reject`, { method: "PATCH", token: managerToken });
  const mine2 = await request("/api/notifications/mine", { token: customerToken });
  check("customer notified booking_rejected", mine2.json?.notifications?.some((n) => n.type === "booking_rejected") && mine2.json?.unreadCount === 1, JSON.stringify(mine2.json));
  const readAll = await request("/api/notifications/read-all", { method: "PATCH", token: customerToken });
  const mine3 = await request("/api/notifications/mine", { token: customerToken });
  check("read-all clears unread", readAll.json?.updated >= 1 && mine3.json?.unreadCount === 0, JSON.stringify(readAll.json));

  console.log("admin awaiting payments");
  for (const next of ["preparation", "in_progress", "completed"]) {
    const step = await request(`/api/bookings/${booking1.id}/status`, { method: "PATCH", token: managerToken, body: { status: next } });
    check(`manager moves booking1 to ${next}`, step.status === 200, JSON.stringify(step.json));
  }
  const awaiting = await request("/api/admin/awaiting-payments", { token: adminToken });
  check("admin awaiting-payments lists completed unpaid booking1", awaiting.status === 200 && awaiting.json?.bookings?.some((b) => b.id === booking1.id) && awaiting.json?.totalAwaiting === 50000, JSON.stringify(awaiting.json));
  const awaitingForbidden = await request("/api/admin/awaiting-payments", { token: customerToken });
  check("awaiting-payments is admin-only (403)", awaitingForbidden.status === 403, `got ${awaitingForbidden.status}`);

  console.log("admin cancel booking");
  const booking3 = await makeBooking();
  const mgrCancel = await request(`/api/admin/bookings/${booking3.id}/cancel`, { method: "PATCH", token: managerToken });
  check("manager cannot use admin cancel (403)", mgrCancel.status === 403, `got ${mgrCancel.status}`);
  const adminCancel = await request(`/api/admin/bookings/${booking3.id}/cancel`, { method: "PATCH", token: adminToken });
  check("admin cancels pending booking3", adminCancel.status === 200 && adminCancel.json?.booking?.status === "cancelled", JSON.stringify(adminCancel.json));
  const recancel = await request(`/api/admin/bookings/${booking3.id}/cancel`, { method: "PATCH", token: adminToken });
  check("re-cancelling cancelled booking rejected (400)", recancel.status === 400, `got ${recancel.status}`);
  const mine4 = await request("/api/notifications/mine", { token: customerToken });
  check("customer notified booking_cancelled", mine4.json?.notifications?.some((n) => n.type === "booking_cancelled" && n.bookingId === booking3.id), JSON.stringify(mine4.json));
  const mgrMine2 = await request("/api/notifications/mine?limit=50", { token: managerToken });
  check("manager notified booking_cancelled (admin cancel)", mgrMine2.json?.notifications?.some((n) => n.type === "booking_cancelled" && n.bookingId === booking3.id), JSON.stringify(mgrMine2.json?.notifications?.map((n) => n.type)));
  const cancelCompleted = await request(`/api/admin/bookings/${booking1.id}/cancel`, { method: "PATCH", token: adminToken });
  check("admin cannot cancel completed booking (400)", cancelCompleted.status === 400, `got ${cancelCompleted.status}`);

  console.log("admin refund (fake Stripe)");
  // Seed a settled payment for booking1 directly (checkout flow is covered by test:payments).
  const paidInsert = await db.collection("payments").insertOne({
    bookingId: new ObjectId(booking1.id),
    customerId: booking1.customerId,
    managerId: booking1.managerId,
    amount: 50000,
    currency: "BDT",
    tranId: "TESTREFUND1",
    gatewayTranId: "pi_test_123",
    method: "stripe",
    status: "paid",
    paidAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.collection("bookings").updateOne({ _id: new ObjectId(booking1.id) }, { $set: { paymentStatus: "paid" } });

  const mgrRefund = await request(`/api/admin/payments/${paidInsert.insertedId}/refund`, { method: "POST", token: managerToken });
  check("manager cannot refund (403)", mgrRefund.status === 403, `got ${mgrRefund.status}`);
  const refund = await request(`/api/admin/payments/${paidInsert.insertedId}/refund`, { method: "POST", token: adminToken });
  check("admin refunds paid payment", refund.status === 200 && refund.json?.payment?.status === "refunded" && refund.json?.payment?.refundId === "re_test_refund_1", JSON.stringify(refund.json));
  check("fake Stripe refunds called exactly once", refundCalls === 1, `calls=${refundCalls}`);
  const bookingAfterRefund = await request(`/api/bookings/${booking1.id}`, { token: customerToken });
  check("booking paymentStatus refunded after refund", bookingAfterRefund.json?.booking?.paymentStatus === "refunded", JSON.stringify(bookingAfterRefund.json?.booking));
  const mine5 = await request("/api/notifications/mine", { token: customerToken });
  check("customer notified payment_refunded", mine5.json?.notifications?.some((n) => n.type === "payment_refunded"), JSON.stringify(mine5.json?.notifications?.map((n) => n.type)));
  const mgrMine3 = await request("/api/notifications/mine?limit=50", { token: managerToken });
  check("manager notified payment_refunded", mgrMine3.json?.notifications?.some((n) => n.type === "payment_refunded" && n.bookingId === booking1.id), JSON.stringify(mgrMine3.json?.notifications?.map((n) => n.type)));
  const reRefund = await request(`/api/admin/payments/${paidInsert.insertedId}/refund`, { method: "POST", token: adminToken });
  check("re-refunding refunded payment rejected (400)", reRefund.status === 400, `got ${reRefund.status}`);
  const repay = await request(`/api/payments/initiate/${booking1.id}`, { method: "POST", token: customerToken });
  check("refunded booking can be paid again (new checkout)", (repay.status === 200 || repay.status === 201) && Boolean(repay.json?.gatewayUrl), `got ${repay.status} ${JSON.stringify(repay.json)}`);

  console.log("booking reports (PRD Admin §F)");
  const reportOther = await request(`/api/bookings/${booking1.id}/report`, { method: "POST", token: customer2Token, body: { reason: "Not my booking" } });
  check("cannot report another customer's booking (403)", reportOther.status === 403, `got ${reportOther.status}`);
  const reportEmpty = await request(`/api/bookings/${booking1.id}/report`, { method: "POST", token: customerToken, body: { reason: "  " } });
  check("empty report reason rejected (400)", reportEmpty.status === 400, `got ${reportEmpty.status}`);
  const report = await request(`/api/bookings/${booking1.id}/report`, { method: "POST", token: customerToken, body: { reason: "Wrong menu served at my event" } });
  check("customer reports own booking", report.status === 200 && Boolean(report.json?.booking?.reportedAt) && report.json?.booking?.reportReason === "Wrong menu served at my event", JSON.stringify(report.json));
  const adminMine = await request("/api/notifications/mine", { token: adminToken });
  check("admin notified booking_reported", adminMine.json?.notifications?.some((n) => n.type === "booking_reported" && n.bookingId === booking1.id) && adminMine.json?.unreadCount >= 1, JSON.stringify(adminMine.json));
  const reportAgain = await request(`/api/bookings/${booking1.id}/report`, { method: "POST", token: customerToken, body: { reason: "Second report" } });
  check("duplicate report rejected (400)", reportAgain.status === 400, `got ${reportAgain.status}`);
  const reportedList = await request("/api/admin/bookings?reported=true", { token: adminToken });
  check("admin reported-only filter lists booking1", reportedList.status === 200 && reportedList.json?.bookings?.some((b) => b.id === booking1.id), JSON.stringify(reportedList.json?.bookings?.map((b) => b.id)));
  const dismiss = await request(`/api/admin/bookings/${booking1.id}/report/dismiss`, { method: "PATCH", token: adminToken });
  check("admin dismisses report", dismiss.status === 200 && dismiss.json?.booking?.reportedAt === null, JSON.stringify(dismiss.json));
  const reportedAfter = await request("/api/admin/bookings?reported=true", { token: adminToken });
  check("dismissed booking leaves reported filter", reportedAfter.json?.bookings?.every((b) => b.id !== booking1.id), JSON.stringify(reportedAfter.json?.bookings?.map((b) => b.id)));
  const dismissAgain = await request(`/api/admin/bookings/${booking1.id}/report/dismiss`, { method: "PATCH", token: adminToken });
  check("dismissing unreported booking rejected (400)", dismissAgain.status === 400, `got ${dismissAgain.status}`);

  await closeDB();
} catch (err) {
  failures += 1;
  console.error("Notifications smoke crashed:", err);
} finally {
  if (server) await new Promise((r) => server.close(r));
  fakeStripe.close();
  await mongod.stop();
}
console.log(failures === 0 ? "\nALL NOTIFICATION SMOKE TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
