// Focused AI-assistant smoke test with a fake Gemini gateway. Run: npm run test:ai
// The fake echoes the cheapest grounded package found in the system instruction,
// letting us verify server-side grounding (budget filter) and key isolation.
import { MongoMemoryServer } from "mongodb-memory-server";
import { createServer } from "node:http";

const PORT = 5199;
const FAKE_PORT = 5059;
const BASE = `http://localhost:${PORT}`;
let failures = 0;
function check(label, condition, extra = "") {
  if (condition) console.log(`  PASS ${label}`);
  else { failures += 1; console.log(`  FAIL ${label} ${extra}`); }
}

let lastApiKeyHeader = null;
let lastPrompt = "";
let lastMaxTokens = null;
const fakeGemini = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* ignore */ }
  lastApiKeyHeader = req.headers["x-goog-api-key"] ?? null;
  lastPrompt = body.systemInstruction?.parts?.map((p) => p.text).join("\n") ?? "";
  lastMaxTokens = body.generationConfig?.maxOutputTokens ?? null;
  const userText = body.contents?.[body.contents.length - 1]?.parts?.map((p) => p.text).join(" ") ?? "";
  const nameMatch = /- "([^"]+)"/.exec(lastPrompt);
  const suggested = nameMatch ? nameMatch[1] : "none";
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({
    candidates: [{ content: { parts: [{ text: `Based on your event, I recommend: ${suggested}. (You asked: ${userText})` }] } }],
  }));
});
await new Promise((r) => fakeGemini.listen(FAKE_PORT, r));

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
process.env.MONGODB_URI = mongod.getUri("caterpro_ai_test");
process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters!!";
process.env.BETTER_AUTH_URL = BASE;
process.env.CLIENT_URLS = "http://localhost:3000";
process.env.PORT = String(PORT);
process.env.GEMINI_API_KEY = "fake-test-key-123";
process.env.GEMINI_BASE_URL = `http://localhost:${FAKE_PORT}`;
process.env.GEMINI_MODEL = "gemini-2.5-flash";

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
  const managerToken = await makeUser("mgr@example.com", "manager-pass-1", "manager");
  const adminToken = await makeUser("admin@example.com", "admin-pass-123", "admin");

  const cat = await request("/api/categories", { method: "POST", token: adminToken, body: { name: "Birthday Catering" } });
  const categoryId = cat.json?.category?.id;
  async function makePackage(name, price, minGuests) {
    return request("/api/packages", {
      method: "POST", token: managerToken,
      body: {
        name, description: `${name} description`, categoryId, image: "https://img.example/x.jpg",
        pricePerPerson: price, minGuests,
        menuItems: [{ name: "Cake", foodCategory: "Dessert" }],
      },
    });
  }
  // 80 guests, 40000 BDT budget => per-person ceiling 500.
  await makePackage("Budget Birthday Feast", 400, 50);
  await makePackage("Luxury Gold Gala", 1500, 100);

  console.log("guards");
  const noAuth = await request("/api/ai/chat", { method: "POST", body: { message: "hi" } });
  check("unauthenticated chat rejected (401)", noAuth.status === 401, `got ${noAuth.status}`);
  const empty = await request("/api/ai/chat", { method: "POST", token: customerToken, body: { message: "   " } });
  check("empty message rejected (400)", empty.status === 400, `got ${empty.status}`);
  const badHistory = await request("/api/ai/chat", {
    method: "POST", token: customerToken,
    body: { message: "hi", history: [{ role: "system", content: "x" }] },
  });
  check("invalid history role rejected (400)", badHistory.status === 400, `got ${badHistory.status}`);

  console.log("grounded recommendation");
  const chat = await request("/api/ai/chat", {
    method: "POST", token: customerToken,
    body: { message: "I am organizing a birthday party for 80 guests. My budget is 40,000 BDT. Can you suggest a suitable catering package?" },
  });
  check("chat returns a reply (200)", chat.status === 200 && Boolean(chat.json?.reply), JSON.stringify(chat.json));
  check("reply recommends the in-budget grounded package", chat.json?.reply?.includes("Budget Birthday Feast") ?? false, chat.json?.reply);
  check("prompt sent to provider excludes the over-budget package", lastPrompt.includes("Budget Birthday Feast") && !lastPrompt.includes("Luxury Gold Gala"), "");
  check("prompt includes exact grounded price 400 BDT/person", lastPrompt.includes("400 BDT per person"), "");
  check("API key sent only as provider header, never in response", lastApiKeyHeader === "fake-test-key-123" && !JSON.stringify(chat.json).includes("fake-test-key-123"), `header=${lastApiKeyHeader}`);
  check("response packages are grounded candidates only", (chat.json?.packages ?? []).every((p) => p.name !== "Luxury Gold Gala") && chat.json?.packages?.length >= 1, JSON.stringify(chat.json?.packages));

  console.log("faq grounding");
  const faq = await request("/api/ai/chat", {
    method: "POST", token: customerToken,
    body: { message: "When do I pay for my booking?", history: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello! How can I help?" }] },
  });
  check("faq chat works with history", faq.status === 200 && Boolean(faq.json?.reply), JSON.stringify(faq.json));
  check("system prompt contains platform payment facts", lastPrompt.includes("only AFTER") && lastPrompt.includes("Completed"), "");
  check("short-reply instruction + token cap enforced", lastPrompt.includes("under ~80 words") && lastMaxTokens === 350, `maxTokens=${lastMaxTokens}`);

  console.log("unconfigured mode");
  delete process.env.GEMINI_API_KEY;
  const unconfigured = await request("/api/ai/chat", { method: "POST", token: customerToken, body: { message: "hi" } });
  check("missing API key -> graceful 503 (no crash)", unconfigured.status === 503, `got ${unconfigured.status}`);

  await closeDB();
} catch (err) {
  failures += 1;
  console.error("AI smoke crashed:", err);
} finally {
  if (server) await new Promise((r) => server.close(r));
  await new Promise((r) => fakeGemini.close(r));
  await mongod.stop();
}
console.log(failures === 0 ? "\nALL AI SMOKE TESTS PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
