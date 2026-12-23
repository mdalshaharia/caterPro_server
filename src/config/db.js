import { MongoClient } from "mongodb";

let client = null;
let db = null;

export async function connectDB() {
  if (db) return db;
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn("MONGODB_URI is not set — database connection skipped.");
    return null;
  }
  const nextClient = new MongoClient(uri, {
    // Fail fast on unreachable clusters (e.g. Atlas IP allowlist) instead of
    // hanging serverless invocations for the 30s driver default.
    serverSelectionTimeoutMS: 5000,
    maxPoolSize: 5,
  });
  try {
    await nextClient.connect();
    const nextDb = nextClient.db();
    await createIndexes(nextDb);
    client = nextClient;
    db = nextDb;
    console.log("Connected to MongoDB");
    return db;
  } catch (err) {
    await nextClient.close().catch(() => {});
    throw err;
  }
}

// Index creation is best-effort: a single conflicting index (e.g. pre-existing
// foreign data in the target database) must never take the whole server down.
// Uniqueness rules are also enforced in the route layer as a backstop.
async function createIndexes(database) {
  const indexes = [
    ["packages", { isActive: 1, createdAt: -1 }],
    ["packages", { managerId: 1 }],
    ["packages", { categoryId: 1 }],
    ["packages", { name: "text" }],
    ["bookings", { customerId: 1, createdAt: -1 }],
    ["bookings", { managerId: 1, status: 1 }],
    ["payments", { tranId: 1 }, { unique: true }],
    ["payments", { bookingId: 1, status: 1 }],
    ["payments", { managerId: 1, status: 1 }],
    ["payments", { customerId: 1 }],
    // At most one successful payment per booking, enforced by the database.
    ["payments", { bookingId: 1 }, { unique: true, partialFilterExpression: { status: "paid" } }],
    ["reviews", { bookingId: 1 }, { unique: true }],
    ["reviews", { createdAt: -1 }],
    ["notifications", { userId: 1, createdAt: -1 }],
  ];
  for (const [collection, keys, options] of indexes) {
    try {
      await database.collection(collection).createIndex(keys, options);
    } catch (err) {
      console.warn(`Index skipped for ${collection}: ${err.message}`);
    }
  }
}

export function getDB() {
  return db;
}

export function getClient() {
  return client;
}

export async function pingDB() {
  if (!db) return false;
  try {
    await db.command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export async function closeDB() {
  if (client) await client.close();
  client = null;
  db = null;
}
