import "dotenv/config";
import { connectDB } from "../src/config/db.js";
import { createAuth } from "../src/auth/auth.js";
import { createApp } from "../src/app.js";

let appPromise = null;

async function initApp() {
  let db = null;
  let auth = null;

  try {
    db = await connectDB();
  } catch (err) {
    console.error("Failed to connect to MongoDB:", err.message);
  }

  if (db) {
    try {
      auth = createAuth(db);
    } catch (err) {
      console.error("Auth disabled:", err.message);
    }
  } else {
    console.warn("Auth disabled: no database connection. Check MONGODB_URI.");
  }

  return createApp({ auth, db });
}

function getApp() {
  if (!appPromise) {
    appPromise = initApp().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

export default async function handler(req, res) {
  try {
    const app = await getApp();
    return app(req, res);
  } catch (err) {
    console.error("Server failed to initialize:", err);
    res.status(500).json({ message: "Server failed to initialize" });
  }
}
