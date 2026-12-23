import express from "express";
import cors from "cors";
import { toNodeHandler } from "better-auth/node";
import healthRoutes from "./routes/health.js";
import { createUserRoutes } from "./routes/users.js";
import { createCategoryRoutes } from "./routes/categories.js";
import { createPackageRoutes } from "./routes/packages.js";
import { createBookingRoutes } from "./routes/bookings.js";
import { createPaymentRoutes, createStripeWebhookHandler } from "./routes/payments.js";
import { createStatsRoutes } from "./routes/stats.js";
import { createReviewRoutes } from "./routes/reviews.js";
import { createAiRoutes } from "./routes/ai.js";
import { createNotificationRoutes } from "./routes/notifications.js";
import { createContactRoutes } from "./routes/contact.js";

export function createApp({ auth = null, db = null } = {}) {
  const app = express();

  const allowedOrigins = (process.env.CLIENT_URLS || "http://localhost:3000")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  // In development also allow the common local variants (127.0.0.1 host and
  // Next dev falling back to port 3001) so the browser doesn't fail preflight.
  const isLocalDevOrigin = (origin) =>
    process.env.NODE_ENV !== "production" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin) || isLocalDevOrigin(origin)) {
          return callback(null, true);
        }
        // Disallowed origins simply get no CORS grant (browser blocks the call);
        // throwing here would surface as a 500 instead.
        return callback(null, false);
      },
      credentials: true,
    }),
  );

  // BetterAuth must be mounted before the JSON body parser (it reads the raw stream).
  if (auth) {
    app.all("/api/auth/*splat", toNodeHandler(auth));
  }

  // Stripe webhook must be mounted before the JSON parser (raw body needed
  // for signature verification).
  if (db) {
    app.post("/api/payments/webhook", express.raw({ type: "application/json" }), createStripeWebhookHandler(db));
  }

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  app.use(express.json());
  // Payment gateway callbacks arrive as form-encoded POSTs.
  app.use(express.urlencoded({ extended: false }));

  app.get("/", (_req, res) => {
    res.json({ status: "ok", message: "CaterPro server is running" });
  });

  app.use("/api/health", healthRoutes);
  if (auth && db) {
    app.use("/api", createUserRoutes(db));
  }
  if (db) {
    app.use("/api", createCategoryRoutes(db));
    app.use("/api", createPackageRoutes(db));
    app.use("/api", createBookingRoutes(db));
    app.use("/api", createPaymentRoutes(db));
    app.use("/api", createStatsRoutes(db));
    app.use("/api", createReviewRoutes(db));
    app.use("/api", createAiRoutes(db));
    app.use("/api", createNotificationRoutes(db));
    app.use("/api", createContactRoutes(db));
  }

  // Unknown API routes return JSON 404 (client handles page-level 404s).
  app.use((req, res) => {
    res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(err.status || 500).json({ message: err.message || "Internal server error" });
  });

  return app;
}
