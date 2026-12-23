import { APIError, betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { ObjectId } from "mongodb";

export function getAuthBaseURL() {
  const url = process.env.BETTER_AUTH_URL || `http://localhost:${process.env.PORT || 5000}`;
  return url.replace(/\/$/, "");
}

function trustedOrigins() {
  const origins = (process.env.CLIENT_URLS || "http://localhost:3000")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (process.env.NODE_ENV !== "production") {
    // Match the CORS dev allowance (127.0.0.1 host / Next dev on port 3001).
    origins.push(
      "http://127.0.0.1:3000",
      "http://localhost:3001",
      "http://127.0.0.1:3001",
    );
  }
  return [...new Set(origins)];
}

export function createAuth(db) {
  const googleConfigured = Boolean(
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET,
  );
  // No fallback: signing tokens with a known default secret would let anyone
  // forge valid JWTs, so refuse to start without a real secret.
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be set to at least 32 characters");
  }

  const baseURL = getAuthBaseURL();
  const isHttps = baseURL.startsWith("https://");

  return betterAuth({
    baseURL,
    secret,
    trustedOrigins: trustedOrigins(),
    // The client and API are deployed on different origins (e.g. two
    // *.vercel.app domains), which browsers treat as cross-site. Lax cookies
    // are dropped on cross-site fetches, so sessions and the Google OAuth
    // state cookie never persist. None+Secure allows them over HTTPS.
    advanced: {
      defaultCookieAttributes: isHttps
        ? { sameSite: "none", secure: true }
        : { sameSite: "lax", secure: false },
    },
    // No `client` passed to the adapter: standalone MongoDB (no transactions),
    // which also works against Atlas later.
    database: mongodbAdapter(db),
    // Deactivated accounts (isActive === false) must not sign in at all —
    // covers email/password and Google sign-in (both create a session here).
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const userId = session?.userId;
            if (!userId) return;
            const or = [{ _id: userId }, { id: String(userId) }];
            if (ObjectId.isValid(userId)) or.push({ _id: new ObjectId(userId) });
            const user = await db.collection("user").findOne({ $or: or });
            if (user && user.isActive === false) {
              throw new APIError("FORBIDDEN", { message: "Account is deactivated" });
            }
          },
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    // Link a Google sign-in to an existing email/password account with the same
    // email instead of failing with account_not_linked. Google verifies email
    // ownership, so it is a trusted provider (docs/concepts/users-accounts).
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ["google"],
        // Local email/password sign-ups are unverified (no email verification
        // flow), so the default true would reject linking them to Google.
        requireLocalEmailVerified: false,
      },
    },
    socialProviders: googleConfigured
      ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          },
        }
      : undefined,
    user: {
      additionalFields: {
        // Server-owned: never accepted from client input (input: false).
        role: {
          type: ["customer", "manager", "admin"],
          required: false,
          defaultValue: "customer",
          input: false,
        },
        isActive: {
          type: "boolean",
          required: false,
          defaultValue: true,
          input: false,
        },
        phone: { type: "string", required: false },
        address: { type: "string", required: false },
        businessName: { type: "string", required: false },
        businessDescription: { type: "string", required: false },
        businessImage: { type: "string", required: false },
      },
    },
    plugins: [
      jwt({
        jwt: {
          definePayload: ({ user }) => ({
            id: user.id,
            email: user.email,
            role: user.role,
          }),
        },
      }),
    ],
  });
}
