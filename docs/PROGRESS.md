# PROGRESS

Last updated: 2026-12-22 (Prompt 5 rider locations complete)

## Phase numbering key
Prompt numbers match the order phases were assigned in chat.
Internal build labels (P0–P11) are kept in the detail sections for cross-reference.

## Status overview

| Prompt | Description | Internal label | Status |
|---|---|---|---|
| 1 | Scaffold: folders, env, migrations, health, Swagger, render.yaml | P0 | ✅ Done |
| 1 | Auth: register, login, JWT, roles, eval hook | P1 + P7 | ✅ Done |
| 3 | Orders: POST /api/orders, GET, state machine, idempotency | P2 | ✅ Done |
| 4 | Payments webhook: HMAC-SHA256, raw body, idempotent | P6 | ✅ Done |
| 5 | Locations: POST /api/riders/:id/location, Redis GEO, offline sweeper | P3 | ✅ Done |
| 6 | Dispatch: BullMQ, offer locks, 30 s expiry, accept, safety-net | P4 | ⏳ Pending |
| — | Tracking: SSE, Redis pub/sub, ETA, heartbeat | P5 | ⏳ Pending |
| — | AI Support: tool calls, ownership, fallback template | P8 | ⏳ Pending |
| — | Admin & Ops: delay report, admin cancel rules | P9 | ⏳ Pending |
| — | Bonus: surge-aware assignment, batch 2 orders to one rider | P10 | ⏳ Pending |
| — | Tests & Simulator: race tests, 200-order/100-rider script, README | P11 | ⏳ Pending |

---

## Phase details

### Prompt 1 — Scaffold (P0)
- **Status:** ✅ Done (2026-12-21) — commit `d3ec564`, fix `db0a2ff`
- **Done:**
  - Folder structure: src/modules/{auth,orders,riders,dispatch,tracking,payments,support,eval,admin}, src/{config,db,redis,queue,middleware}, migrations/, tests/, scripts/, docs/
  - package.json with all dependencies (express, pg, ioredis, bullmq, zod, jwt, bcrypt, swagger-ui-express, jest, supertest)
  - src/config/env.js — Zod schema validates all env vars at startup
  - src/db/index.js — pg pool (max 10)
  - src/db/migrate.js — alphabetical SQL migration runner with tracking table
  - migrations/001_initial_schema.sql — all 7 tables + partial unique indexes on offers
  - src/redis/index.js — shared ioredis client
  - src/middleware/errorHandler.js — createError() + global handler; Zod errors auto-formatted
  - src/middleware/notFound.js — 404 with error envelope
  - src/app.js — Express: morgan, json body parser (rawBody stored), /health, /docs (Swagger UI), trust proxy = 1
  - src/server.js — migrations → admin seed → HTTP listen; graceful shutdown
  - docs/openapi.yaml — full OpenAPI 3.0.3 spec
  - .env.example, .gitignore, render.yaml (singapore, free tier, JWT auto-generated, secrets sync:false)
- **Tests:** GET /health → 200, GET /docs/ → 200, GET /api/nonexistent → 404 envelope ✅

---

### Prompt 1 — Auth + Eval hook (P1 + P7)
- **Status:** ✅ Done (2026-12-21) — commit `434c6f9`
- **Done:**
  - src/modules/auth/schema.js — Zod register/login; role enum excludes 'admin'
  - src/modules/auth/jwt.js — signToken() 7-day, signEvalToken() 30-day, verifyToken()
  - src/modules/auth/service.js — register() (user + riders row in one tx), login() (bcrypt), seedAdmin() (idempotent)
  - src/modules/auth/routes.js — POST /api/auth/register, POST /api/auth/login; rate-limited 20/15 min
  - src/middleware/authenticate.js — authenticate (Bearer + ?token=), requireRole(), requireOwnerOrAdmin()
  - src/modules/eval/schema.js, service.js, routes.js — POST /api/eval/actors; 30-day tokens; gated by ENABLE_EVAL
- **Tests:** 30/30 (auth.test.js 19, eval.test.js 11) ✅

---

### Pre-build safety fixes
- **Status:** ✅ Done (2026-12-21) — commit `163b15c`
- trust proxy = 1 added to app.js (Render load-balancer IP fix for rate limiting)
- testDb.js hard-fails if TEST_DATABASE_URL is empty or same host as DATABASE_URL
- TEST_DATABASE_URL must be a separate Neon branch (not a schema inside production)

---

### Prompt 3 — Orders (P2)
- **Status:** ✅ Done (2026-12-22) — commit `87a3ce7` — pushed to origin/main
- **Done:**
  - src/modules/orders/schema.js — Zod for create (restaurant_id / restaurantId alias) and status update
  - src/modules/orders/service.js — createOrder() idempotency in one tx; getOrder(); updateOrderStatus() with SELECT…FOR UPDATE, full state machine, capacity release on DELIVERED/CANCELLED
  - src/modules/orders/routes.js — POST /api/orders, GET /api/orders/:id, POST /api/orders/:id/status; dispatch stub called after commit
  - Idempotency: INSERT…ON CONFLICT DO NOTHING; same key+body → 200 cached; different body → 422; keys scoped per customer
  - State machine: PLACED→ACCEPTED (PAID only), ACCEPTED→READY, READY→PICKED_UP (assigned rider), PICKED_UP→DELIVERED, CANCELLED rules per spec; terminal states block all further transitions
  - Order JSON: id, status, total at top level (not wrapped)
  - Drop falls back to customer saved lat/lng; pickup from restaurant saved location
- **Decisions:**
  - Role-not-permitted → 409; identity failure (wrong restaurant, unassigned rider) → 403
  - onDispatch callback so P6/dispatch can replace the stub without touching service.js
- **Tests:** 44/44 (orders.test.js): 8 create, 4 idempotency, 1 race (20 concurrent → 1 order), 5 GET, 10 legal transitions, 15 illegal, 2 capacity release ✅

---

### Prompt 4 — Payments webhook (P6)
- **Status:** ✅ Done (2026-12-22) — commit follows
- **Done:**
  - `src/modules/payments/service.js` — `verifySignature()`: parses `t=,v1=`, checks ±300 s tolerance with `Math.abs`, computes HMAC-SHA256, compares with `crypto.timingSafeEqual` (constant-time, prevents timing attacks); `processPayment()`: order-exists check → idempotency INSERT ON CONFLICT → amount vs total check → SET payment_status=PAID → log order_event — all in one transaction
  - `src/modules/payments/routes.js` — POST /api/payments/webhook; reads `req.rawBody` (set by global `express.json` verify callback, no extra parser needed); handles `payment.succeeded` only; ignores other event types with 200
  - `scripts/pay.js` — CLI script: signs a webhook with the correct HMAC and sends it to any server URL
  - Wired `/api/payments` into `src/app.js` and `tests/helpers/testApp.js`
- **Decisions:**
  - Order existence checked with `SELECT … FOR UPDATE` as the first step (before INSERT into webhook_events) to avoid a FK violation returning 500 on unknown order IDs
  - Duplicate events (same event_id): `INSERT ON CONFLICT DO NOTHING` → 0 rows → rollback → return `{duplicate:true}` — the amount-mismatch check never runs for replays, so a forged replay with wrong amount still returns `{received:true,duplicate:true}` (the original valid record already exists in webhook_events)
  - `malformed-sig` case: `v1=` field missing → length mismatch or no-field guard → 401 before any HMAC work
- **Tests:** 22/22 (payments.test.js): 3 valid, 2 duplicate, 6 signature failures, 2 amount mismatch, 3 accept-gate, 6 edge cases ✅
  - Edge case 1: wrong-amount event rolls back — same event_id re-used with correct amount succeeds
  - Edge case 2: unknown order_id returns standard 404 envelope, never 500
  - Edge case 3: unsupported event type returns 200 (or clean 400), never 500; order stays PENDING
  - Edge case 4: second payment.succeeded with new event_id on already-PAID order — 200, one PAYMENT_RECEIVED log entry only
  - Edge case 5: signature over compact JSON rejected when pretty-printed body is sent — proves raw body is used

---

### Prompt 5 — Locations (P3)
- **Status:** ✅ Done (2026-12-22)
- **Done:**
  - `src/modules/riders/schema.js` — Zod `{lat, lng}` validation; passthrough for extra fields (spec §7)
  - `src/modules/riders/routes.js` — POST /api/riders/:id/location (rider-only, ownership check, Redis only, 204); GET /api/riders/:id/offers (rider or admin, returns `{offers:[{offer_id,order_id}]}` for PENDING unexpired offers); POST /api/riders/:id/offers/:offerId/accept → 501 NOT_IMPLEMENTED until phase 6
  - `src/server.js` — `startOfflineSweeper()` scheduled with `setInterval`; interval configurable via `SWEEPER_INTERVAL_MS` env var (default 30 s); timer uses `.unref()` so it never blocks process exit; no Postgres queries inside the sweeper
  - `src/app.js` — `/api/riders` route mounted
  - `tests/helpers/testApp.js` — riders route added
  - `tests/helpers/testRedis.js` — lightweight test-only Redis client (finite retry count, `lazyConnect:true`) so Jest exits cleanly without hanging on the shared `maxRetriesPerRequest:null` client required by BullMQ
  - `tests/riders.test.js` — 25 tests
- **Decisions:**
  - The shared `src/redis/index.js` keeps `maxRetriesPerRequest:null` (BullMQ requirement). Tests use a separate `testRedis` client with `maxRetriesPerRequest:3` and `lazyConnect:true` to avoid Jest hang on teardown.
  - Sweeper uses `timer.unref()` so it does not keep the process alive when graceful shutdown is signalled.
  - `findNearbyRiders` filters by last-seen inside the loop — GEOSEARCH returns all members within radius regardless of freshness, then we exclude those with stale timestamps.
- **Tests:** 25/25 (riders.test.js): 11 location endpoint, 3 offline exclusion, 4 sweeper, 6 offers endpoint, 1 accept stub ✅

---

### Prompt 6 — Dispatch (P4)
- **Status:** ⏳ Pending
- **Pending:** BullMQ queue setup, dispatch worker (GEOSEARCH → offer creation with FOR UPDATE SKIP LOCKED), 30 s expiry job, accept endpoint, safety-net Redis set, startup rebuild, sweeper
- **How to test:** concurrent accepts → only one wins; offer expires → next rider offered

---

### Tracking (P5)
- **Status:** ⏳ Pending
- **Pending:** GET /api/orders/:id/track SSE, Redis pub/sub fan-out, snapshot on connect, 15 s heartbeat, ETA formula

---

### AI Support (P8)
- **Status:** ⏳ Pending
- **Pending:** POST /api/support/ask, tool calls (get_order, timeline, rider_location, classify_delay), server-side ownership, fallback template, GET /api/admin/delays

---

### Bonus (P10)
- **Status:** ⏳ Pending
- **Pending:** surge-aware radius/ETA multiplier, batch 2 orders to one rider

---

### Tests & Simulator (P11)
- **Status:** ⏳ Pending
- **Pending:** dispatch race integration tests, 200-order/100-rider simulator script, README
