# PROGRESS

Last updated: 2026-12-22 (P2 orders complete)

## Status overview

| Phase | Description | Status |
|---|---|---|
| P0 | Scaffold: folders, package.json, env, migrations, health | ✅ Done |
| P1 | Auth: users, JWT, roles, register/login, error format | ✅ Done |
| P2 | Orders: create, idempotency, state machine, status transitions | ✅ Done |
| P3 | Riders & Locations: Redis GEO, lastseen, offline sweeper | ⏳ Pending |
| P4 | Dispatch: BullMQ worker, offer locks, 30s expiry, fallback | ⏳ Pending |
| P5 | Tracking: SSE, Redis pub/sub, ETA, heartbeat | ⏳ Pending |
| P6 | Payments: raw-body, HMAC verify, idempotent webhook | ⏳ Pending |
| P7 | Eval hook: seeded actors, long-lived tokens, ENABLE_EVAL gate | ✅ Done |
| P8 | AI Support: tool calls, ownership check, fallback template | ⏳ Pending |
| P9 | Admin & Ops: delay report, admin cancel rules | ⏳ Pending |
| P10 | Bonus: surge-aware assignment, batch 2 orders to one rider | ⏳ Pending |
| P11 | Tests & Simulator: race tests, 200-order/100-rider script, README | ⏳ Pending |

---

## Phase details

### P0 – Scaffold
- **Status:** ✅ Done (2026-12-21)
- **Done:**
  - Folder structure: src/modules/{auth,orders,riders,dispatch,tracking,payments,support,eval,admin}, src/{config,db,redis,queue,middleware}, migrations/, tests/, scripts/, docs/
  - package.json with all Phase 1–8 dependencies (express, pg, ioredis, bullmq, zod, jwt, bcrypt, swagger-ui-express, jest, supertest)
  - src/config/env.js – zod schema validates all env vars at startup; exits cleanly with a readable error if anything is missing
  - src/db/index.js – pg pool (max 10), query() and connect() helpers
  - src/db/migrate.js – reads migrations/*.sql alphabetically, tracks in schema_migrations table, skips already-applied files
  - migrations/001_initial_schema.sql – all tables: users, riders, orders, order_events, idempotency_keys, offers, webhook_events; partial unique indexes on offers
  - src/redis/index.js – shared ioredis client (maxRetriesPerRequest: null for BullMQ)
  - src/middleware/errorHandler.js – createError() helper + express error handler; Zod errors auto-formatted
  - src/middleware/notFound.js – 404 handler with error envelope
  - src/app.js – Express app: morgan logging, json body parser (stores rawBody for webhook), /health, /docs (Swagger UI), route stubs commented in
  - src/server.js – runs migrations then starts HTTP; graceful shutdown on SIGTERM/SIGINT
  - docs/openapi.yaml – full OpenAPI 3.0.3 spec covering all required endpoints
  - .env.example – every env var documented
  - .env – local copy (in .gitignore); 4 lines for user to fill in
  - .gitignore – excludes .env, node_modules
  - render.yaml – web service (singapore, free, node) + keyvalue (singapore, free, noeviction); JWT_SECRET auto-generated; secrets use sync:false; REDIS_URL wired from Key Value via fromService.connectionString
- **Pending:** —
- **Decisions:**
  - rawBody stored in req.rawBody via express.json verify callback (used by webhook HMAC check in Phase 6)
  - Single ioredis client shared across all modules (avoids connection limit on free Redis)
  - pg pool max=10 to keep Neon within free compute budget
- **How to test:** `GET /health` → 200 `{"status":"ok",...}` ✅ | `GET /docs/` → 200 ✅ | `GET /api/nonexistent` → 404 error envelope ✅

### P1 – Auth
- **Status:** ✅ Done (2026-12-21)
- **Done:**
  - `src/modules/auth/schema.js` – Zod schemas for register and login; role enum blocks 'admin' at validation layer
  - `src/modules/auth/jwt.js` – `signToken()` (7-day), `signEvalToken()` (30-day), `verifyToken()`
  - `src/modules/auth/service.js` – `register()` (creates user + riders row in one transaction), `login()` (bcrypt compare), `seedAdmin()` (idempotent, runs at startup)
  - `src/modules/auth/routes.js` – POST /api/auth/register, POST /api/auth/login; rate-limited 20 req/15 min per IP
  - `src/middleware/authenticate.js` – `authenticate` (Bearer + ?token= for SSE), `requireRole(...roles)`, `requireOwnerOrAdmin(getOwnerId)`
  - Admin seeded at startup from ADMIN_EMAIL / ADMIN_PASSWORD env vars; registration endpoint blocks role='admin' at the Zod schema level
- **Decisions:**
  - bcrypt SALT_ROUNDS=12 for real users, 10 for eval seeding speed
  - Rate limit only on login and register (not on all /api routes — load test must not be blocked)
  - `requireOwnerOrAdmin` accepts a function so it can extract owner ID from any part of req (params, body, pre-loaded resource)
- **How to test:** 19 passing Jest tests covering all branches ✅

### P7 – Eval hook
- **Status:** ✅ Done (2026-12-21)
- **Done:**
  - `src/modules/eval/schema.js` – Zod schema for POST /api/eval/actors body
  - `src/modules/eval/service.js` – seeds riders, restaurants, customers in one transaction; each gets a 30-day JWT; riders row inserted with correct capacity
  - `src/modules/eval/routes.js` – POST /api/eval/actors, no auth required, mounted only when ENABLE_EVAL=true
  - `tests/eval.test.js` – 11 tests: shape, counts, token expiry, DB rows, roles, validation errors, no-auth check
- **Decisions:**
  - Eval tokens use `signEvalToken()` with 30-day expiry to outlast the contest window
  - Eval user emails are unique-ified with timestamp + random hex so repeated calls don't collide
  - Route gated by `env.ENABLE_EVAL` in app.js — not reachable on deployments with the flag off
- **How to test:** 11 passing Jest tests ✅

### Pre-P2 Safety Fixes (2026-12-21)
- **trust proxy** — Added `app.set('trust proxy', 1)` to `src/app.js`. Without it, Render's load-balancer IP is used as the client IP; every user shares one rate-limit bucket, making the limiter useless.
- **Test database guard** — `tests/helpers/testDb.js` now hard-exits with a clear message if `TEST_DATABASE_URL` is empty **or** points to the same hostname as `DATABASE_URL`. Tests can no longer silently run against production.
- **⚠️ Action needed from Aryan before running tests**: Create a Neon branch called "test": `console.neon.tech → your project → Branches → New Branch → base "main", untick "Copy data"`. Paste its connection string as `TEST_DATABASE_URL` in `.env`.

### P2 – Orders
- **Status:** ✅ Done (2026-12-22)
- **Done:**
  - `src/modules/orders/schema.js` – Zod schemas for create (accepts both `restaurant_id` and `restaurantId`) and status update
  - `src/modules/orders/service.js` – `createOrder()` with full idempotency in one transaction; `getOrder()`; `updateOrderStatus()` with `SELECT … FOR UPDATE` row lock, full state machine, permission checks, capacity release on DELIVERED/CANCELLED
  - `src/modules/orders/routes.js` – POST /api/orders, GET /api/orders/:id, POST /api/orders/:id/status; dispatch enqueue called AFTER commit (stub until P4)
  - Idempotency: `INSERT … ON CONFLICT DO NOTHING` — same key+body → 200 with cached response; different body → 422; keys are scoped per customer
  - State machine enforces spec exactly: PLACED→ACCEPTED requires PAID; restaurant must own order; assigned rider check; terminal states block all transitions; READY→CANCELLED only by admin
  - Order JSON shape: `id`, `status`, `total` at top level (not wrapped)
  - Drop location falls back to customer's saved lat/lng when not in body
  - Pickup lat/lng populated from restaurant's saved location
- **Decisions:**
  - Role-not-permitted → 409 (not 403); 403 reserved for identity checks (wrong restaurant, unassigned rider)
  - `onDispatch` passed as a callback so routes.js can swap in the real queue in P4 without touching service.js
- **How to test:** 44 passing Jest tests: 8 create, 4 idempotency, 1 parallel race (20 concurrent → exactly 1 order), 5 GET, 10 legal transitions, 15 illegal transitions, 2 capacity release ✅

### P3 – Riders & Locations
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** riders table, POST /api/riders/:id/location, Redis GEO, offline sweeper
- **Decisions:** —
- **How to test:** ping location → verify GEOSEARCH finds it; silence 60 s → disappears

### P4 – Dispatch
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** BullMQ worker, offer creation with row locks, expiry job, accept endpoint, safety-net set
- **Decisions:** —
- **How to test:** concurrent accepts → only one wins; offer expires → next rider offered

### P5 – Tracking
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** SSE endpoint, Redis pub/sub, snapshot on connect, 15 s heartbeat, ETA formula
- **Decisions:** —
- **How to test:** subscribe → trigger status change → event arrives without polling

### P6 – Payments
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** webhook_events table, raw-body parse, HMAC-SHA256, idempotent insert
- **Decisions:** —
- **How to test:** forged sig → 401; replay → 200 duplicate; correct → order updated

### Pre-P2 safety fixes (2026-12-21)
- **trust proxy**: Added `app.set('trust proxy', 1)` to `src/app.js`. Without this Render's load-balancer IP is used as the client IP, making rate limiting useless (all users share one limit bucket).
- **test database guard**: `tests/helpers/testDb.js` now hard-exits with a clear message if `TEST_DATABASE_URL` is empty OR if it points to the same hostname as `DATABASE_URL`. Tests can no longer accidentally run against the production database. A second Neon branch is required before tests can run.
- **Action required from Aryan**: Create a Neon branch called "test" (console.neon.tech → your project → Branches → New Branch → base "main", no data copy) and paste its connection string as `TEST_DATABASE_URL` in `.env`.

### P8 – AI Support
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** POST /api/support/ask, tool calls, ownership check, fallback template
- **Decisions:** —
- **How to test:** ask about own order → real status; wrong order → 403; model down → template

### P9 – Admin & Ops
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** GET /api/admin/delays, admin seed from env, admin cancel rules
- **Decisions:** —
- **How to test:** admin token cancels READY order; customer token cannot

### P10 – Bonus
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** surge-aware radius/ETA multiplier, batch 2 orders to one rider
- **Decisions:** —
- **How to test:** load test shows surge active; two orders dispatched to same rider

### P11 – Tests & Simulator
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** Jest race tests, 200-order/100-rider simulator, README
- **Decisions:** —
- **How to test:** simulator runs clean; race test reports zero double assignments
