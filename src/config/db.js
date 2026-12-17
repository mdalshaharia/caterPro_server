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
