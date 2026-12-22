// Focused booking-workflow smoke test against in-memory MongoDB. Run: npm run test:bookings
import { MongoMemoryServer } from "mongodb-memory-server";

const PORT = 5057;
const BASE = `http://localhost:${PORT}`;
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

const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri("caterpro_bookings_test");
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters!!";
process.env.BETTER_AUTH_URL = BASE;
process.env.CLIENT_URLS = "http://localhost:3000";
process.env.PORT = String(PORT);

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
  const manager2Token = await makeUser("mgr2@example.com", "manager-pass-2", "manager");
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
  check("package seeded for booking tests", pkgRes.status === 201, JSON.stringify(pkgRes.json));

  const future = "2027-06-15";
  console.log("booking creation + server-side totals");
  const tampered = await request("/api/bookings", {
    method: "POST", token: customerToken,
    body: { packageId, eventType: "Wedding", eventDate: future, location: "Dhaka Hall", guests: 120, totalAmount: 1 },
  });
  check("client-sent totalAmount rejected (strict schema)", tampered.status === 400, `got ${tampered.status}`);

  const tooFew = await request("/api/bookings", {
    method: "POST", token: customerToken,
    body: { packageId, eventType: "Wedding", eventDate: future, location: "Dhaka Hall", guests: 50 },
  });
  check("guests below package minimum rejected (400)", tooFew.status === 400, `got ${tooFew.status}`);

  const past = await request("/api/bookings", {
    method: "POST", token: customerToken,
    body: { packageId, eventType: "Wedding", eventDate: "2020-01-01", location: "Dhaka Hall", guests: 120 },
  });
  check("past event date rejected (400)", past.status === 400, `got ${past.status}`);

  const tomorrowDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const tooSoon = await request("/api/bookings", {
    method: "POST", token: customerToken,
    body: { packageId, eventType: "Wedding", eventDate: tomorrowDate, location: "Dhaka Hall", guests: 120 },
  });
  check("event date less than 2 days ahead rejected (400)", tooSoon.status === 400, `got ${tooSoon.status} ${JSON.stringify(tooSoon.json)}`);

  const created = await request("/api/bookings", {
    method: "POST", token: customerToken,
    body: { packageId, eventType: "Wedding", eventDate: future, location: "Dhaka Hall", guests: 120, specialInstructions: "Extra spicy" },
  });
  check("booking created with server total 500x120=60000", created.status === 201 && created.json?.booking?.totalAmount === 60000 && created.json?.booking?.status === "pending", JSON.stringify(created.json));
  const bookingId = created.json?.booking?.id;

  const managerBooking = await request("/api/bookings", {
    method: "POST", token: managerToken,
    body: { packageId, eventType: "Wedding", eventDate: future, location: "Dhaka Hall", guests: 120 },
  });
  check("manager cannot create bookings (403)", managerBooking.status === 403, `got ${managerBooking.status}`);

  console.log("access control + detail");
  const otherCustomerView = await request(`/api/bookings/${bookingId}`, { token: customer2Token });
  check("other customer cannot view booking (403)", otherCustomerView.status === 403, `got ${otherCustomerView.status}`);
  const managerView = await request(`/api/bookings/${bookingId}`, { token: managerToken });
  check("owning manager can view booking + customer info", managerView.status === 200 && Boolean(managerView.json?.booking?.customer?.name), JSON.stringify(managerView.json));
  const adminView = await request(`/api/bookings/${bookingId}`, { token: adminToken });
  check("admin can view booking", adminView.status === 200, `got ${adminView.status}`);

  console.log("accept / reject / cancel rules");
  const customerAccept = await request(`/api/bookings/${bookingId}/accept`, { method: "PATCH", token: customerToken });
  check("customer cannot accept own booking (403)", customerAccept.status === 403, `got ${customerAccept.status}`);
  const wrongManagerAccept = await request(`/api/bookings/${bookingId}/accept`, { method: "PATCH", token: manager2Token });
  check("other manager cannot accept (403)", wrongManagerAccept.status === 403, `got ${wrongManagerAccept.status}`);

  const second = await request("/api/bookings", {
    method: "POST", token: customerToken,
    body: { packageId, eventType: "Birthday", eventDate: future, location: "Home", guests: 100 },
  });
  const secondId = second.json?.booking?.id;
  const cancelSecond = await request(`/api/bookings/${secondId}/cancel`, { method: "PATCH", token: customerToken });
  check("customer cancels pending booking", cancelSecond.status === 200 && cancelSecond.json?.booking?.status === "cancelled", JSON.stringify(cancelSecond.json));

  const third = await request("/api/bookings", {
    method: "POST", token: customerToken,
    body: { packageId, eventType: "Birthday", eventDate: future, location: "Home", guests: 100 },
  });
  const thirdId = third.json?.booking?.id;
  const rejected = await request(`/api/bookings/${thirdId}/reject`, { method: "PATCH", token: managerToken });
  check("manager rejects pending booking", rejected.status === 200 && rejected.json?.booking?.status === "rejected", JSON.stringify(rejected.json));

  const accepted = await request(`/api/bookings/${bookingId}/accept`, { method: "PATCH", token: managerToken });
  check("manager accepts pending booking -> confirmed (no payment needed)", accepted.status === 200 && accepted.json?.booking?.status === "confirmed" && accepted.json?.booking?.paymentStatus === "pending", JSON.stringify(accepted.json));
  const reAccept = await request(`/api/bookings/${bookingId}/accept`, { method: "PATCH", token: managerToken });
  check("re-accepting confirmed booking rejected (400)", reAccept.status === 400, `got ${reAccept.status}`);
  const cancelConfirmed = await request(`/api/bookings/${bookingId}/cancel`, { method: "PATCH", token: customerToken });
  check("customer cannot cancel confirmed booking (400)", cancelConfirmed.status === 400, `got ${cancelConfirmed.status}`);

  console.log("event progression (no skipping)");
  const skip = await request(`/api/bookings/${bookingId}/status`, { method: "PATCH", token: managerToken, body: { status: "completed" } });
  check("confirmed -> completed skip rejected (400)", skip.status === 400, `got ${skip.status}`);
  for (const next of ["preparation", "in_progress", "completed"]) {
    const step = await request(`/api/bookings/${bookingId}/status`, { method: "PATCH", token: managerToken, body: { status: next } });
    check(`manager moves booking to ${next}`, step.status === 200 && step.json?.booking?.status === next, JSON.stringify(step.json));
  }
  const finalDetail = await request(`/api/bookings/${bookingId}`, { token: customerToken });
  check("completed booking still unpaid until Stage 5 payment", finalDetail.json?.booking?.status === "completed" && finalDetail.json?.booking?.paymentStatus === "pending", JSON.stringify(finalDetail.json?.booking));

  console.log("lists");
  const mine = await request(`/api/bookings/mine`, { token: customerToken });
  check("customer lists own bookings (3)", mine.json?.bookings?.length === 3, JSON.stringify(mine.json?.bookings?.length));
  const managerCompleted = await request(`/api/manager/bookings?status=completed`, { token: managerToken });
  check("manager filters bookings by status", managerCompleted.json?.bookings?.length === 1, JSON.stringify(managerCompleted.json));
  const adminSearch = await request(`/api/admin/bookings?search=cust`, { token: adminToken });
  check("admin searches bookings by customer name", adminSearch.status === 200 && adminSearch.json?.total === 3, JSON.stringify(adminSearch.json));

  console.log("package snapshot integrity");
  await request(`/api/packages/${packageId}`, { method: "PUT", token: managerToken, body: { pricePerPerson: 999 } });
  const afterPriceChange = await request(`/api/bookings/${bookingId}`, { token: customerToken });
  check("booking total snapshot unchanged after package price edit", afterPriceChange.json?.booking?.totalAmount === 60000 && afterPriceChange.json?.booking?.pricePerPerson === 500, JSON.stringify(afterPriceChange.json?.booking));

  await closeDB();
} catch (err) {
  failures += 1;
  console.error("Bookings smoke crashed:", err);
} finally {
  if (server) await new Promise((r) => server.close(r));
  await mongod.stop();
}
console.log(failures === 0 ? "\nALL BOOKING SMOKE TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
