// Focused categories/packages smoke test against in-memory MongoDB. Run: npm run test:packages
import { MongoMemoryServer } from "mongodb-memory-server";

const PORT = 5056;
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
process.env.MONGODB_URI = mongod.getUri("caterpro_packages_test");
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

  async function makeUser(email, password) {
    const up = await request("/api/auth/sign-up/email", {
      method: "POST", body: { name: email.split("@")[0], email, password },
    });
    return up.json?.user ?? up.json;
  }
  async function tokenFor(email, password) {
    const signIn = await request("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
    const t = await request("/api/auth/token", { cookie: signIn.cookie });
    return t.json?.token;
  }
  async function setRole(email, role) {
    await db.collection("user").updateOne({ email }, { $set: { role } });
  }

  const customer = await makeUser("cust@example.com", "customer-pass-1");
  const manager1 = await makeUser("mgr1@example.com", "manager-pass-1");
  const manager2 = await makeUser("mgr2@example.com", "manager-pass-2");
  const admin = await makeUser("admin@example.com", "admin-pass-123");
  await setRole("mgr1@example.com", "manager");
  await setRole("mgr2@example.com", "manager");
  await setRole("admin@example.com", "admin");
  await db.collection("user").updateOne({ email: "mgr1@example.com" }, { $set: { businessName: "Mgr One Catering" } });

  const customerToken = await tokenFor("cust@example.com", "customer-pass-1");
  const manager1Token = await tokenFor("mgr1@example.com", "manager-pass-1");
  const manager2Token = await tokenFor("mgr2@example.com", "manager-pass-2");
  const adminToken = await tokenFor("admin@example.com", "admin-pass-123");
  check("tokens issued for all roles", Boolean(customerToken && manager1Token && manager2Token && adminToken));

  console.log("categories");
  const custCreate = await request("/api/categories", { method: "POST", token: customerToken, body: { name: "Wedding" } });
  check("customer cannot create category (403)", custCreate.status === 403, `got ${custCreate.status}`);
  const cat = await request("/api/categories", { method: "POST", token: adminToken, body: { name: "Wedding Catering", description: "Weddings", image: "https://img.example/w.jpg" } });
  check("admin creates category (201)", cat.status === 201, JSON.stringify(cat.json));
  const categoryId = cat.json?.category?.id;
  const cat2 = await request("/api/categories", { method: "POST", token: adminToken, body: { name: "Corporate Catering" } });
  const category2Id = cat2.json?.category?.id;
  const dup = await request("/api/categories", { method: "POST", token: adminToken, body: { name: "wedding catering" } });
  check("duplicate category name rejected (409)", dup.status === 409, `got ${dup.status}`);
  const list = await request("/api/categories");
  check("public category list", list.status === 200 && list.json?.categories?.length === 2, JSON.stringify(list.json));

  console.log("packages CRUD + ownership");
  const badCat = await request("/api/packages", {
    method: "POST", token: manager1Token,
    body: { name: "X", description: "d", categoryId: "000000000000000000000000", image: "https://img.example/x.jpg", pricePerPerson: 100, minGuests: 10, menuItems: [{ name: "Soup", foodCategory: "Appetizer" }] },
  });
  check("create with unknown category rejected (400)", badCat.status === 400, `got ${badCat.status}`);

  const custCreatePkg = await request("/api/packages", {
    method: "POST", token: customerToken,
    body: { name: "X", description: "d", categoryId, image: "https://img.example/x.jpg", pricePerPerson: 100, minGuests: 10, menuItems: [{ name: "Soup", foodCategory: "Appetizer" }] },
  });
  check("customer cannot create package (403)", custCreatePkg.status === 403, `got ${custCreatePkg.status}`);

  async function makePackage(token, overrides) {
    return request("/api/packages", {
      method: "POST", token,
      body: {
        name: "Velvet Wedding Feast", description: "A grand wedding menu", categoryId,
        image: "https://img.example/feast.jpg", pricePerPerson: 500, minGuests: 100, isFeatured: true,
        menuItems: [
          { name: "Chicken Soup", description: "Starter", foodCategory: "Appetizer", image: "https://img.example/soup.jpg" },
          { name: "Beef Curry", description: "Main", foodCategory: "Main Course" },
        ],
        ...overrides,
      },
    });
  }
  const created = await makePackage(manager1Token, {});
  check("manager creates package with menu items (201)", created.status === 201 && created.json?.package?.menuItems?.length === 2, JSON.stringify(created.json));
  const packageId = created.json?.package?.id;

  const otherEdit = await request(`/api/packages/${packageId}`, { method: "PUT", token: manager2Token, body: { pricePerPerson: 1 } });
  check("other manager cannot edit package (403)", otherEdit.status === 403, `got ${otherEdit.status}`);

  const ownerEdit = await request(`/api/packages/${packageId}`, { method: "PUT", token: manager1Token, body: { pricePerPerson: 550 } });
  check("owner updates price", ownerEdit.status === 200 && ownerEdit.json?.package?.pricePerPerson === 550, JSON.stringify(ownerEdit.json));

  const adminEdit = await request(`/api/packages/${packageId}`, { method: "PUT", token: adminToken, body: { additionalInfo: "Reviewed by admin" } });
  check("admin can update any package", adminEdit.status === 200, `got ${adminEdit.status}`);

  console.log("public browsing: search/filter/sort/pagination");
  await makePackage(manager1Token, { name: "Budget Birthday Bites", pricePerPerson: 300, categoryId: category2Id, isFeatured: false });
  await makePackage(manager2Token, { name: "Premium Corporate Lunch", pricePerPerson: 900, categoryId: category2Id, isFeatured: true });

  const all = await request(`/api/packages?limit=2&page=1&sort=price-asc`);
  check("list paginates (total=3, pages=2, first is cheapest)", all.status === 200 && all.json?.total === 3 && all.json?.totalPages === 2 && all.json?.packages?.[0]?.pricePerPerson === 300, JSON.stringify(all.json));
  const page2 = await request(`/api/packages?limit=2&page=2&sort=price-asc`);
  check("page 2 returns remaining package", page2.json?.packages?.length === 1, JSON.stringify(page2.json));
  const searched = await request(`/api/packages?search=velvet`);
  check("search by name (case-insensitive)", searched.json?.total === 1 && searched.json?.packages?.[0]?.name.includes("Velvet"), JSON.stringify(searched.json));
  const filtered = await request(`/api/packages?categoryId=${category2Id}&maxPrice=500`);
  check("filter by category + max price", filtered.json?.total === 1, JSON.stringify(filtered.json));
  const featured = await request(`/api/packages/featured`);
  check("featured returns only featured+active packages", featured.json?.packages?.length === 2, JSON.stringify(featured.json));

  const detail = await request(`/api/packages/${packageId}`);
  check("detail includes menu + manager business", detail.status === 200 && detail.json?.package?.menuItems?.length === 2 && detail.json?.package?.manager?.businessName === "Mgr One Catering", JSON.stringify(detail.json?.package?.manager));

  const mine = await request(`/api/manager/packages`, { token: manager1Token });
  check("manager lists only own packages (2)", mine.json?.packages?.length === 2, JSON.stringify(mine.json));
  const custMine = await request(`/api/manager/packages`, { token: customerToken });
  check("customer blocked from manager packages (403)", custMine.status === 403, `got ${custMine.status}`);

  console.log("delete rules");
  const disposable = await makePackage(manager1Token, { name: "Disposable Pack", pricePerPerson: 100 });
  const disposableId = disposable.json?.package?.id;
  const del = await request(`/api/packages/${disposableId}`, { method: "DELETE", token: manager1Token });
  check("package without bookings hard-deletes", del.status === 200 && del.json?.deactivated === false, JSON.stringify(del.json));
  const gone = await request(`/api/packages/${disposableId}`);
  check("hard-deleted package 404s publicly", gone.status === 404, `got ${gone.status}`);

  await db.collection("bookings").insertOne({ customerId: customer.id, packageId: created.json?.package?._id ?? packageId, status: "pending" });
  // bookings store packageId as ObjectId in Stage 4; insert matching ObjectId form too:
  const { ObjectId } = await import("mongodb");
  await db.collection("bookings").insertOne({ customerId: customer.id, packageId: new ObjectId(packageId), status: "pending" });
  const delReferenced = await request(`/api/packages/${packageId}`, { method: "DELETE", token: manager1Token });
  check("referenced package deactivates instead of deleting", delReferenced.json?.deactivated === true, JSON.stringify(delReferenced.json));
  const inactiveDetail = await request(`/api/packages/${packageId}`);
  check("deactivated package hidden publicly (404)", inactiveDetail.status === 404, `got ${inactiveDetail.status}`);
  const mineAfter = await request(`/api/manager/packages`, { token: manager1Token });
  check("manager still sees deactivated package in own list", mineAfter.json?.packages?.some((p) => p.id === packageId && p.isActive === false), JSON.stringify(mineAfter.json));

  await closeDB();
} catch (err) {
  failures += 1;
  console.error("Packages smoke crashed:", err);
} finally {
  if (server) await new Promise((r) => server.close(r));
  await mongod.stop();
}
console.log(failures === 0 ? "\nALL PACKAGE SMOKE TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
