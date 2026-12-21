# PROGRESS

Last updated: 2026-12-21

## Status overview

| Phase | Description | Status |
|---|---|---|
| P0 | Scaffold: folders, package.json, env, migrations, health | ✅ Done |
| P1 | Auth: users, JWT, roles, register/login, error format | ⏳ Pending |
| P2 | Orders: create, idempotency, state machine, status transitions | ⏳ Pending |
| P3 | Riders & Locations: Redis GEO, lastseen, offline sweeper | ⏳ Pending |
| P4 | Dispatch: BullMQ worker, offer locks, 30s expiry, fallback | ⏳ Pending |
| P5 | Tracking: SSE, Redis pub/sub, ETA, heartbeat | ⏳ Pending |
| P6 | Payments: raw-body, HMAC verify, idempotent webhook | ⏳ Pending |
| P7 | Eval hook: seeded actors, long-lived tokens, ENABLE_EVAL gate | ⏳ Pending |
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
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** users table, JWT, roles, register/login, rate limits
- **Decisions:** —
- **How to test:** register → login → hit protected route with token

### P2 – Orders
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** orders table, idempotency_keys, POST /api/orders, state machine
- **Decisions:** —
- **How to test:** create order twice with same Idempotency-Key → same response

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

### P7 – Eval hook
- **Status:** ⏳ Pending
- **Done:** —
- **Pending:** POST /api/eval/actors, seeded riders/restaurants/customers, 30-day tokens
- **Decisions:** —
- **How to test:** call endpoint → get IDs and tokens → run a mini order flow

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
