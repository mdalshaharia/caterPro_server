// Vercel serverless entry point.
//
// Vercel does not run long-running servers — it invokes this file as a
// function per request. src/index.js (used locally / on long-running hosts)
// listens on a port; here we export the same Express app instead. All routes,
// middleware and env handling are identical (see src/app.js).
import "dotenv/config";
import { connectDB } from "../src/config/db.js";
import { createAuth } from "../src/auth/auth.js";
import { createApp } from "../src/app.js";

// connectDB caches its client/db at module scope, so this runs once per
// warm function instance (cold starts reconnect, as on any serverless host).
let db = null;
try {
  db = await connectDB();
} catch (err) {
  console.error("Failed to connect to MongoDB:", err.message);
}

const auth = db ? createAuth(db) : null;

export default createApp({ auth, db });
