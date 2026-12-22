// Focused auth/RBAC smoke test against an in-memory MongoDB.
// Run: npm test   (downloads a mongod binary on first run via mongodb-memory-server)
import { MongoMemoryServer } from "mongodb-memory-server";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const PORT = 5055;
const BASE = `http://localhost:${PORT}`;

let failures = 0;
function check(label, condition, extra = "") {
  if (condition) {
    console.log(`  PASS ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label} ${extra}`);
  }
}

async function request(path, { method = "GET", body, token, cookie } = {}) {
  // Simulate the browser client: BetterAuth rejects POSTs without a trusted Origin.
  const headers = { Origin: "http://localhost:3000" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  const setCookies = res.headers.getSetCookie?.() ?? [];
  return {
    status: res.status,
    json,
    cookie: setCookies.map((c) => c.split(";")[0]).join("; "),
  };
}

const mongod = await MongoMemoryServer.create();
const uri = mongod.getUri("caterpro_test");
process.env.MONGODB_URI = uri;
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters!!";
process.env.BETTER_AUTH_URL = BASE;
process.env.CLIENT_URLS = "http://localhost:3000";
process.env.PORT = String(PORT);
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;

let server;
try {
  const { connectDB, closeDB } = await import("../src/config/db.js");
  const { createAuth } = await import("../src/auth/auth.js");
  const { createApp } = await import("../src/app.js");

  const db = await connectDB();
  check("db connected", Boolean(db));
  const auth = createAuth(db);
  const app = createApp({ auth, db });
  server = app.listen(PORT);
  await new Promise((resolve) => server.once("listening", resolve));

  console.log("auth: sign-up / sign-in");
  const customerPassword = "customer-pass-1";
  const signUp = await request("/api/auth/sign-up/email", {
    method: "POST",
    body: {
      name: "Test Customer",
      email: "customer@example.com",
      password: customerPassword,
      role: "admin", // must be ignored (server-owned field)
    },
  });
  const signUpUser = signUp.json?.user ?? signUp.json;
  check("sign-up returns 200", signUp.status === 200, `got ${signUp.status} ${JSON.stringify(signUp.json)}`);
  check("role injection ignored (default customer)", signUpUser?.role === "customer", JSON.stringify(signUpUser?.role));
  const customerId = signUpUser?.id;
  check("customer id present", Boolean(customerId));

  const duplicate = await request("/api/auth/sign-up/email", {
    method: "POST",
    body: { name: "Dup", email: "customer@example.com", password: "duplicate-pass-1" },
  });
  check("duplicate email rejected", duplicate.status >= 400, `got ${duplicate.status}`);

  const wrongPw = await request("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "customer@example.com", password: "wrong-password" },
  });
  check("wrong password rejected (401)", wrongPw.status === 401, `got ${wrongPw.status}`);

  const signIn = await request("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "customer@example.com", password: customerPassword },
  });
  check("sign-in returns 200 + cookie", signIn.status === 200 && Boolean(signIn.cookie), `got ${signIn.status}`);

  console.log("jwt: token + verifyAuth + requireRole");
  const tokenRes = await request("/api/auth/token", { cookie: signIn.cookie });
  const customerToken = tokenRes.json?.token;
  check("JWT issued via /api/auth/token", Boolean(customerToken), JSON.stringify(tokenRes.json));

  const noToken = await request("/api/users/me");
  check("no token -> 401", noToken.status === 401, `got ${noToken.status}`);

  const badToken = await request("/api/users/me", { token: "not-a.jwt.token" });
  check("garbage token -> 401", badToken.status === 401, `got ${badToken.status}`);

  const me = await request("/api/users/me", { token: customerToken });
  check("GET /users/me with JWT -> 200 customer", me.status === 200 && me.json?.user?.role === "customer", JSON.stringify(me.json));

  const patchRole = await request("/api/users/me", { method: "PATCH", token: customerToken, body: { role: "manager" } });
  check("PATCH /users/me cannot set role (400 strict)", patchRole.status === 400, `got ${patchRole.status}`);

  const patchName = await request("/api/users/me", {
    method: "PATCH",
    token: customerToken,
    body: { name: "Renamed Customer", phone: "0123456789" },
  });
  check("PATCH /users/me updates allowed fields", patchName.status === 200 && patchName.json?.user?.name === "Renamed Customer" && patchName.json?.user?.role === "customer", JSON.stringify(patchName.json));

  const customerAdminAttempt = await request("/api/admin/users", { token: customerToken });
  check("customer blocked from admin API (403)", customerAdminAttempt.status === 403, `got ${customerAdminAttempt.status}`);

  console.log("admin: seed script + role promotion");
  const serverRoot = fileURLToPath(new URL("..", import.meta.url));
  await execFileAsync(process.execPath, ["scripts/seed-admin.js"], {
    cwd: serverRoot,
    env: {
      ...process.env,
      ADMIN_NAME: "Seeded Admin",
      ADMIN_EMAIL: "seeded-admin@example.com",
      ADMIN_PASSWORD: "seeded-admin-pass",
    },
  });
  const adminSignIn = await request("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "seeded-admin@example.com", password: "seeded-admin-pass" },
  });
  const adminTokenRes = await request("/api/auth/token", { cookie: adminSignIn.cookie });
  const adminToken = adminTokenRes.json?.token;
  const adminMe = await request("/api/users/me", { token: adminToken });
  check("seeded admin signs in with role admin", adminMe.json?.user?.role === "admin", JSON.stringify(adminMe.json));

  const promote = await request(`/api/admin/users/${customerId}/role`, {
    method: "PATCH",
    token: adminToken,
    body: { role: "manager" },
  });
  check("admin promotes customer -> manager", promote.status === 200 && promote.json?.user?.role === "manager", JSON.stringify(promote.json));

  const managerMe = await request("/api/users/me", { token: customerToken });
  check("fresh role applies to existing JWT (no re-login)", managerMe.json?.user?.role === "manager", JSON.stringify(managerMe.json));

  const managerAdminAttempt = await request("/api/admin/users", { token: customerToken });
  check("manager blocked from admin API (403)", managerAdminAttempt.status === 403, `got ${managerAdminAttempt.status}`);

  const listManagers = await request("/api/admin/users?role=manager", { token: adminToken });
  check("admin lists managers", listManagers.status === 200 && listManagers.json?.total >= 1, JSON.stringify(listManagers.json));

  console.log("deactivation + sign-out");
  const deactivate = await request(`/api/admin/users/${customerId}/status`, {
    method: "PATCH",
    token: adminToken,
    body: { isActive: false },
  });
  check("admin deactivates user", deactivate.status === 200 && deactivate.json?.user?.isActive === false, JSON.stringify(deactivate.json));
  const deactivatedMe = await request("/api/users/me", { token: customerToken });
  check("deactivated user's JWT blocked (403)", deactivatedMe.status === 403, `got ${deactivatedMe.status}`);
  const deactivatedSignIn = await request("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "customer@example.com", password: customerPassword },
  });
  check("deactivated user cannot sign in", deactivatedSignIn.status !== 200, `got ${deactivatedSignIn.status} ${JSON.stringify(deactivatedSignIn.json)}`);

  const signOut = await request("/api/auth/sign-out", { method: "POST", cookie: signIn.cookie });
  check("sign-out returns 200", signOut.status === 200, `got ${signOut.status}`);
  const sessionAfter = await request("/api/auth/get-session", { cookie: signIn.cookie });
  check("session gone after sign-out", !sessionAfter.json?.session, JSON.stringify(sessionAfter.json));

  console.log("contact endpoint");
  const contactOk = await request("/api/contact", {
    method: "POST",
    body: { name: "Smoke Tester", email: "smoke@example.com", subject: "Booking help", message: "Hello from smoke test" },
  });
  check("valid contact message accepted (201)", contactOk.status === 201, `got ${contactOk.status} ${JSON.stringify(contactOk.json)}`);
  const contactBad = await request("/api/contact", {
    method: "POST",
    body: { name: "Smoke Tester", email: "not-an-email", message: "Hello" },
  });
  check("invalid contact message rejected (400)", contactBad.status === 400, `got ${contactBad.status}`);

  console.log("health");
  const health = await request("/api/health");
  check("GET /api/health ok + db connected", health.status === 200 && health.json?.db === "connected", JSON.stringify(health.json));

  await closeDB();
} catch (err) {
  failures += 1;
  console.error("Smoke test crashed:", err);
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongod.stop();
}

console.log(failures === 0 ? "\nALL AUTH SMOKE TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
