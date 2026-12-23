# CaterPro — Server

Express.js API for CaterPro (catering service management platform): BetterAuth authentication
with JWT verification, role-based packages/bookings/payments, MongoDB aggregation stats,
Stripe Checkout payments, and a Gemini-powered catering assistant.

- **Live URL:** _not deployed yet — add the production server URL here after deployment (local dev: http://localhost:5000)_
- **Client repo:** https://github.com/mdalshaharia/caterPro_client

## Key features

- BetterAuth email/password + Google auth; JWT verified via JWKS (`jose`), role-based middleware (Admin / Catering Manager / Customer), ownership checks on every resource
- Categories & packages (embedded menus) with server-side search, category/price filters, price sorting, pagination
- Booking lifecycle with server-calculated totals; managers accept/reject and progress events to completion
- Stripe Checkout payments after completion only — server-verified via session retrieval + optional signed webhook; admin refunds, duplicate-payment protection
- MongoDB aggregation analytics (monthly revenue, status distribution, popular packages, bookings per manager) for customer/manager/admin dashboards
- In-app notifications (bell APIs for customers, managers, and admin report alerts); reviews on completed bookings
- Gemini assistant endpoint grounded in live package data (key server-side only)

## Run locally

```bash
copy .env.example .env   # then fill in real values (see Environment below)
npm install
npm run dev              # http://localhost:5000  (health: /api/health)
npm run seed:admin       # create/promote the platform admin from ADMIN_* env vars
$env:SEED_MANAGER_PASSWORD="Manager123!"  # demo manager account (local dev only)
npm run seed:packages    # seed demo manager + 5 categories + 6 packages (idempotent)
```

## Tests (in-memory MongoDB, no external services needed)

```bash
npm test                # auth + RBAC            (24 checks)
npm run test:packages   # categories + packages  (23 checks)
npm run test:bookings   # booking lifecycle      (26 checks)
npm run test:payments   # Stripe flow            (17 checks, fake Stripe API)
npm run test:stats      # stats + reviews + admin(21 checks)
npm run test:ai         # AI assistant grounding (12 checks, fake Gemini)
npm run test:notifications # bell notifications, refunds, booking reports
```

## Environment

| Variable | Required | Notes |
|---|---|---|
| `PORT` | no (5000) | |
| `CLIENT_URLS` | yes | Comma-separated allowed browser origins, e.g. `https://your-client.vercel.app` |
| `MONGODB_URI` | yes | Use a database-scoped URI, e.g. `...mongodb.net:27017/caterpro` |
| `BETTER_AUTH_SECRET` | yes | 32+ characters |
| `BETTER_AUTH_URL` | yes | This server’s public URL, e.g. `https://caterpro-server.onrender.com` (JWT issuer + Google callback base) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | optional | Enables Google sign-in. Authorized redirect URI: `<BETTER_AUTH_URL>/api/auth/callback/google` |
| `ADMIN_NAME` / `ADMIN_EMAIL` / `ADMIN_PASSWORD` | for seeding | Used by `npm run seed:admin` |
| `STRIPE_SECRET_KEY` | for payments | Test (`sk_test_…`) or live key. Until set, payment initiation returns 503 |
| `STRIPE_WEBHOOK_SECRET` | optional | Enables `POST /api/payments/webhook` (signed). Without it, payments finalize via success-return session retrieval |
| `STRIPE_PUBLISH_KEY` / `STRIPE_API_BASE_URL` | optional | Publishable key (unused by hosted Checkout); API base override for tests/proxies, default `https://api.stripe.com` |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | for AI chat | Until set, `/api/ai/chat` returns 503. Default model `gemini-3.5-flash-lite` |

Never commit real values — `.env` is gitignored; only `.env.example` is tracked.

## Deploying on Vercel

Vercel runs the API as a serverless function: `api/index.js` exports the same Express app (see `src/index.js` for local/long-running hosts), and `vercel.json` rewrites all paths to it.

1. Import this repo in Vercel (root directory = repo root, framework preset **Other**, no build command needed).
2. Set env vars in the Vercel project settings (same keys as `.env.example`): `MONGODB_URI`, `BETTER_AUTH_SECRET` (32+ chars), `BETTER_AUTH_URL=https://<your-server-domain>`, `CLIENT_URLS=https://<your-client-domain>`, `NODE_ENV=production`, plus optional `GOOGLE_*`, `STRIPE_*` (live keys + webhook secret), `GEMINI_*`.
3. MongoDB Atlas → Network Access: allow `0.0.0.0/0` (Vercel egress IPs are dynamic, otherwise connections time out).
4. Google sign-in (optional): add redirect URI `https://<your-server-domain>/api/auth/callback/google` in Google Console.
5. Stripe webhook (optional): endpoint `https://<your-server-domain>/api/payments/webhook`.
6. Seed the admin: run `npm run seed:admin` with production `MONGODB_URI` + `ADMIN_*` values. Verify `https://<your-server-domain>/api/health` returns `db: connected`.

## API summary

- Auth: `/api/auth/*` (BetterAuth: email/password, Google, JWT via `/api/auth/token` + `/jwks`)
- Users/profile/admin: `/api/users/me`, `/api/admin/users`
- Categories/packages: `/api/categories`, `/api/admin/categories`, `/api/packages`, `/api/packages/featured`, `/api/manager/packages`, `/api/admin/packages`
- Bookings: `/api/bookings`, `/api/bookings/mine`, `/api/manager/bookings`, `/api/admin/bookings`
- Payments: `/api/payments/initiate/:bookingId`, `/api/payments/success|fail|cancel|ipn`, `/api/manager/payments`, `/api/admin/transactions`
- Stats/reviews/AI: `/api/stats/customer|manager|admin`, `/api/reviews`, `/api/ai/chat`
- Protected routes require `Authorization: Bearer <BetterAuth JWT>`; role checks run server-side.

## Stack & npm packages

Node ≥20, Express 5, MongoDB (native driver).

- **Dependencies:** express, better-auth (+ @better-auth/mongo-adapter), mongodb, jose (JWKS verification), zod, cors, dotenv
- **Dev only:** mongodb-memory-server (tests)
