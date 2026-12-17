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
  client = new MongoClient(uri);
  await client.connect();
  db = client.db();
  await Promise.all([
    db.collection("packages").createIndex({ isActive: 1, createdAt: -1 }),
    db.collection("packages").createIndex({ managerId: 1 }),
    db.collection("packages").createIndex({ categoryId: 1 }),
    db.collection("packages").createIndex({ name: "text" }),
    db.collection("bookings").createIndex({ customerId: 1, createdAt: -1 }),
    db.collection("bookings").createIndex({ managerId: 1, status: 1 }),
    db.collection("payments").createIndex({ tranId: 1 }, { unique: true }),
    db.collection("payments").createIndex({ bookingId: 1, status: 1 }),
    db.collection("payments").createIndex({ managerId: 1, status: 1 }),
    db.collection("payments").createIndex({ customerId: 1 }),
    db.collection("reviews").createIndex({ bookingId: 1 }, { unique: true }),
    db.collection("reviews").createIndex({ createdAt: -1 }),
    // At most one successful payment per booking, enforced by the database.
    db.collection("payments").createIndex(
      { bookingId: 1 },
      { unique: true, partialFilterExpression: { status: "paid" } },
    ),
  ]);
  console.log("Connected to MongoDB");
  return db;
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
