import "dotenv/config";
import { connectDB, closeDB } from "./config/db.js";
import { createAuth } from "./auth/auth.js";
import { createApp } from "./app.js";

const PORT = process.env.PORT || 5000;

async function start() {
  let db = null;
  let auth = null;
  try {
    db = await connectDB();
  } catch (err) {
    console.error("Failed to connect to MongoDB (server still starting):", err.message);
  }

  if (db) {
    auth = createAuth(db);
  } else {
    console.warn("Auth disabled: no database connection. Set MONGODB_URI.");
  }

  const app = createApp({ auth, db });
  const server = app.listen(PORT, () => {
    console.log(`CaterPro server listening on http://localhost:${PORT}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await closeDB();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start();
