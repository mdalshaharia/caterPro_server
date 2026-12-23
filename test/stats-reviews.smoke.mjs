// Stage 6 smoke test: aggregation stats, reviews, admin package management. Run: npm run test:stats
import { MongoMemoryServer } from "mongodb-memory-server";

const PORT = 5199;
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
process.env.MONGODB_URI = mongod.getUri("caterpro_stats_test");
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters!!";
process.env.BETTER_AUTH_URL = BASE;
process.env.CLIENT_URLS = "http://localhost:3000";
process.env.PORT = String(PORT);

let server;
try {
  const { connectDB, closeDB } = await import("../src/config/db.js");
  const { createAuth } = await import("../src/auth/auth.js");
  const { createApp } = await import("../src/app.js");
  const { ObjectId } = await import("mongodb");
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
  const categoryId = cat.json?.category?.id;
  async function makePackage(name, price) {
    const res = await request("/api/packages", {
      method: "POST", token: managerToken,
      body: {
        name, description: "Menu", categoryId, image: "https://img.example/x.jpg",
        pricePerPerson: price, minGuests: 10,
        menuItems: [{ name: "Dish", foodCategory: "Main Course" }],
      },
    });
    return res.json?.package?.id;
  }
  const pkgA = await makePackage("Package Alpha", 500);
  const pkgB = await makePackage("Package Beta", 300);

  async function makeBooking(packageId, guests, targetStatus) {
    const created = await request("/api/bookings", {
      method: "POST", token: customerToken,
      body: { packageId, eventType: "Wedding", eventDate: "2027-06-15", location: "Hall", guests },
    });
    const id = created.json?.booking?.id;
    if (targetStatus === "pending") return id;
    await request(`/api/bookings/${id}/accept`, { method: "PATCH", token: managerToken });
    const steps = ["preparation", "in_progress", "completed"];
    for (const step of steps) {
      if (step === targetStatus || steps.indexOf(step) < steps.indexOf(targetStatus)) {
        await request(`/api/bookings/${id}/status`, { method: "PATCH", token: managerToken, body: { status: step } });
      }
      if (step === targetStatus) break;
    }
    return id;
  }

  const completedA = await makeBooking(pkgA, 100, "completed"); // 50000
  const completedA2 = await makeBooking(pkgA, 100, "completed");
  const completedB = await makeBooking(pkgB, 100, "completed"); // 30000, will stay unpaid
  const pendingB = await makeBooking(pkgB, 100, "pending");
  const confirmedA = await makeBooking(pkgA, 100, "confirmed");

  // Seed paid payments directly (aggregation inputs): this month + a fixed earlier month.
  const now = new Date();
  const earlier = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
  const custDoc = await db.collection("user").findOne({ email: "cust@example.com" });
  const mgrDoc = await db.collection("user").findOne({ email: "mgr@example.com" });
  const customerId = custDoc.id ?? String(custDoc._id);
  const managerId = mgrDoc.id ?? String(mgrDoc._id);
  await db.collection("payments").insertMany([
    { bookingId: new ObjectId(completedA), customerId, managerId, amount: 50000, currency: "BDT", tranId: "T1", status: "paid", paidAt: now, createdAt: now, updatedAt: now },
    { bookingId: new ObjectId(completedA2), customerId, managerId, amount: 50000, currency: "BDT", tranId: "T2", status: "paid", paidAt: earlier, createdAt: earlier, updatedAt: earlier },
  ]);
  await db.collection("bookings").updateOne({ _id: new ObjectId(completedA) }, { $set: { paymentStatus: "paid" } });

  console.log("customer stats");
  const custStats = await request("/api/stats/customer", { token: customerToken });
  check("customer totals (5 bookings, 1 pending, 1 active-confirmed, 3 completed)",
    custStats.json?.totalBookings === 5 && custStats.json?.pendingRequests === 1 && custStats.json?.confirmedBookings === 1 && custStats.json?.completedEvents === 3,
    JSON.stringify(custStats.json));
  check("customer totalAmountPaid = 100000 (seeded payments)", custStats.json?.totalAmountPaid === 100000, JSON.stringify(custStats.json?.totalAmountPaid));
  check("customer recent bookings returned (5)", custStats.json?.recentBookings?.length === 5);
  const mgrCustStats = await request("/api/stats/customer", { token: managerToken });
  check("manager blocked from customer stats (403)", mgrCustStats.status === 403, `got ${mgrCustStats.status}`);

  console.log("manager stats");
  const mgrStats = await request("/api/stats/manager", { token: managerToken });
  check("manager counts (2 packages, 5 requests, 3 completed, 2 awaiting)",
    mgrStats.json?.totalPackages === 2 && mgrStats.json?.totalBookingRequests === 5 && mgrStats.json?.completedEvents === 3 && mgrStats.json?.awaitingPayment === 2,
    JSON.stringify(mgrStats.json));
  check("manager revenue 100000 + 2 transactions", mgrStats.json?.totalRevenue === 100000 && mgrStats.json?.successfulTransactions === 2, JSON.stringify(mgrStats.json));
  const monthlyTotal = (mgrStats.json?.monthlyRevenue ?? []).reduce((s, r) => s + r.revenue, 0);
  check("monthly revenue aggregation sums to 100000 across months", monthlyTotal === 100000 && (mgrStats.json?.monthlyRevenue?.length ?? 0) >= 2, JSON.stringify(mgrStats.json?.monthlyRevenue));
  const mSeries = mgrStats.json?.monthlyRevenue ?? [];
  const mTxTotal = mSeries.reduce((s, r) => s + r.transactions, 0);
  const sortedAsc = mSeries.every((r, i) => i === 0 || mSeries[i - 1].month < r.month);
  check("monthly revenue zero-filled trailing 6 months (sorted, txns preserved)", mSeries.length === 6 && sortedAsc && mTxTotal === 2 && mSeries.some((r) => r.revenue === 0), JSON.stringify(mSeries));
  const dist = Object.fromEntries((mgrStats.json?.statusDistribution ?? []).map((d) => [d.status, d.count]));
  check("status distribution correct", dist.completed === 3 && dist.pending === 1 && dist.confirmed === 1, JSON.stringify(dist));
  check("popular packages: Alpha (3 bookings) first", mgrStats.json?.popularPackages?.[0]?.packageName === "Package Alpha" && mgrStats.json?.popularPackages?.[0]?.bookings === 3, JSON.stringify(mgrStats.json?.popularPackages));

  console.log("admin stats");
  const adminStats = await request("/api/stats/admin", { token: adminToken });
  check("admin totals (2 customers, 1 manager, 2 packages, 5 bookings, 3 completed, revenue 100000)",
    adminStats.json?.totalCustomers === 2 && adminStats.json?.totalManagers === 1 && adminStats.json?.totalPackages === 2 &&
    adminStats.json?.totalBookings === 5 && adminStats.json?.totalCompletedEvents === 3 && adminStats.json?.totalRevenueReceived === 100000,
    JSON.stringify(adminStats.json));
  check("bookings by manager: sole manager has all 5 bookings",
    adminStats.json?.bookingsByManager?.length === 1 &&
    adminStats.json?.bookingsByManager?.[0]?.managerId === String(managerId) &&
    adminStats.json?.bookingsByManager?.[0]?.bookings === 5,
    JSON.stringify(adminStats.json?.bookingsByManager));

  console.log("admin packages management");
  const delReferenced = await request(`/api/packages/${pkgB}`, { method: "DELETE", token: managerToken });
  check("package with bookings deactivates on delete", delReferenced.json?.deactivated === true, JSON.stringify(delReferenced.json));
  const adminPkgs = await request(`/api/admin/packages?isActive=false`, { token: adminToken });
  check("admin lists inactive packages", adminPkgs.json?.packages?.length === 1 && adminPkgs.json?.packages?.[0]?.id === pkgB, JSON.stringify(adminPkgs.json));
  const reactivate = await request(`/api/admin/packages/${pkgB}/visibility`, { method: "PATCH", token: adminToken, body: { isActive: true } });
  check("admin reactivates package visibility", reactivate.json?.package?.isActive === true, JSON.stringify(reactivate.json));
  const mgrAdminPkgs = await request(`/api/admin/packages`, { token: managerToken });
  check("manager blocked from admin packages (403)", mgrAdminPkgs.status === 403, `got ${mgrAdminPkgs.status}`);

  console.log("reviews");
  const earlyReview = await request("/api/reviews", { method: "POST", token: customerToken, body: { bookingId: pendingB, rating: 5, comment: "Great" } });
  check("cannot review pending booking (400)", earlyReview.status === 400, `got ${earlyReview.status}`);
  const otherReview = await request("/api/reviews", { method: "POST", token: customer2Token, body: { bookingId: completedA, rating: 1 } });
  check("other customer cannot review (403)", otherReview.status === 403, `got ${otherReview.status}`);
  const review = await request("/api/reviews", { method: "POST", token: customerToken, body: { bookingId: completedA, rating: 5, comment: "Excellent food and service!" } });
  check("review created on completed booking (201)", review.status === 201 && review.json?.review?.rating === 5 && review.json?.review?.packageName === "Package Alpha", JSON.stringify(review.json));
  const dupReview = await request("/api/reviews", { method: "POST", token: customerToken, body: { bookingId: completedA, rating: 4 } });
  check("duplicate review rejected (409)", dupReview.status === 409, `got ${dupReview.status}`);
  const badRating = await request("/api/reviews", { method: "POST", token: customerToken, body: { bookingId: completedA2, rating: 9 } });
  check("rating >5 rejected (400)", badRating.status === 400, `got ${badRating.status}`);
  const testimonials = await request("/api/reviews/testimonials");
  check("public testimonials include the review with customer name", testimonials.json?.reviews?.length === 1 && testimonials.json?.reviews?.[0]?.comment?.includes("Excellent"), JSON.stringify(testimonials.json));
  const ownReview = await request(`/api/reviews/booking/${completedA}`, { token: customerToken });
  check("customer fetches own booking review", ownReview.json?.review?.rating === 5, JSON.stringify(ownReview.json));

  await closeDB();
} catch (err) {
  failures += 1;
  console.error("Stats/reviews smoke crashed:", err);
} finally {
  if (server) await new Promise((r) => server.close(r));
  await mongod.stop();
}
console.log(failures === 0 ? "\nALL STATS/REVIEWS SMOKE TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
