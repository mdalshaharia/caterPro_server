import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";

export function getAuthBaseURL() {
  const url = process.env.BETTER_AUTH_URL || `http://localhost:${process.env.PORT || 5000}`;
  return url.replace(/\/$/, "");
}

function trustedOrigins() {
  return (process.env.CLIENT_URLS || "http://localhost:3000")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function createAuth(db) {
  const googleConfigured = Boolean(
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET,
  );

  return betterAuth({
    baseURL: getAuthBaseURL(),
    secret: process.env.BETTER_AUTH_SECRET || "dev-only-change-me-secret-32chars!!",
    trustedOrigins: trustedOrigins(),
    // No `client` passed to the adapter: standalone MongoDB (no transactions),
    // which also works against Atlas later.
    database: mongodbAdapter(db),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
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
