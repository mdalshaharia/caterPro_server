import "dotenv/config";
import { connectDB, closeDB } from "../src/config/db.js";
import { createAuth } from "../src/auth/auth.js";

// Creates (or promotes) the platform admin from env vars:
//   ADMIN_NAME (optional), ADMIN_EMAIL, ADMIN_PASSWORD (min 8 chars)
// Usage: npm run seed:admin
const { ADMIN_NAME = "Admin", ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error("ADMIN_EMAIL and ADMIN_PASSWORD must be set in server/.env");
  process.exit(1);
}
if (ADMIN_PASSWORD.length < 8) {
  console.error("ADMIN_PASSWORD must be at least 8 characters");
  process.exit(1);
}

const db = await connectDB();
if (!db) {
  console.error("Could not connect to MongoDB. Check MONGODB_URI.");
  process.exit(1);
}

const auth = createAuth(db);
const existing = await db.collection("user").findOne({ email: ADMIN_EMAIL });

if (!existing) {
  await auth.api.signUpEmail({
    body: { name: ADMIN_NAME, email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  console.log(`Created user ${ADMIN_EMAIL}`);
} else {
  console.log(`User ${ADMIN_EMAIL} already exists — promoting to admin`);
}

await db
  .collection("user")
  .updateOne(
    { email: ADMIN_EMAIL },
    { $set: { role: "admin", isActive: true, emailVerified: true, updatedAt: new Date() } },
  );

const admin = await db.collection("user").findOne({ email: ADMIN_EMAIL });
console.log(`Admin ready: ${admin.email} (role: ${admin.role})`);

await closeDB();
process.exit(0);
