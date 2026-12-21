# AI LOG

This file records what AI wrote, what the human checked, what broke, and how it was fixed.
Never invent a check. Only log things that actually happened.

---

## 2026-12-21 — Planning session

### What AI did
- Read PROJECT_SPEC.md in full.
- Produced a 10-line problem summary, a 12-phase build plan, a contradictions/risks analysis, and a list of questions for the owner.
- Created docs/PROGRESS.md and docs/AI_LOG.md.

### What the human checked
- (pending — owner to review the plan and confirm before P0 starts)

### What broke
- Nothing yet. No code written.

### Decisions made
- Lock order: ORDER → RIDER → OFFER consistently in all transactions to prevent deadlocks.
- Eval tokens will use 30-day JWT expiry and the entire /api/eval router is hard-gated behind ENABLE_EVAL=true.
- users table will get lat/lng columns to support the "drop falls back to customer's saved location" assumption.
- AI support module will degrade to a template answer when LLM_API_KEY is absent.
- Single shared ioredis client for BullMQ to stay within free Redis connection limits.

## 2026-12-21 — P0 Scaffold

### What AI did
- Created package.json with all runtime and dev dependencies.
- Created .gitignore (excludes .env, node_modules).
- Created .env.example (all env vars documented).
- Created .env (local copy, pre-filled with safe placeholders; 4 lines flagged for user to fill in).
- Created src/config/env.js: zod schema validates every env var; exits on startup if anything invalid.
- Created src/db/index.js: pg connection pool (max 10).
- Created src/db/migrate.js: reads migrations/*.sql alphabetically, tracks applied files in schema_migrations.
- Created migrations/001_initial_schema.sql: users, riders, orders, order_events, idempotency_keys, offers, webhook_events tables; all constraints and partial unique indexes as per spec.
- Created src/redis/index.js: shared ioredis client.
- Created src/middleware/errorHandler.js: createError() + global error handler with Zod support.
- Created src/middleware/notFound.js: 404 handler.
- Created docs/openapi.yaml: full OpenAPI 3.0.3 spec for all required endpoints.
- Created src/app.js: Express app with morgan, json body parser (rawBody stored), /health, /docs, route stubs.
- Created src/server.js: runs migrations then HTTP server, graceful shutdown.
- Created render.yaml: verified field names against live Render docs (type: keyvalue, maxmemoryPolicy, ipAllowList, fromService.property: connectionString, generateValue, sync: false).
- Created all module stub folders with .gitkeep.

### What the human checked
- (pending – Aryan to fill in DATABASE_URL and REDIS_URL in .env, run `npm start`, then confirm)

### What broke
- Nothing. All three automated in-process checks passed:
  - GET /health → 200 {"status":"ok","uptime":0,"timestamp":"..."}
  - GET /docs/  → 200 (Swagger UI HTML)
  - GET /api/nonexistent → 404 {"error":{"code":"NOT_FOUND","message":"Route GET /api/nonexistent not found","details":[]}}

### Decisions made
- rawBody captured in express.json verify callback (not a separate raw-body-parser) so that the same body parser covers all routes.
- ioredis maxRetriesPerRequest: null required by BullMQ – set at construction.
- render.yaml uses fromService.property: connectionString (not fromDatabase – Key Value is a service, not a database in Render's model).
- sync: false used for DATABASE_URL, WEBHOOK_SECRET, LLM_*, ADMIN_* so Render prompts for them on first deploy without hardcoding secrets.
- JWT_SECRET uses generateValue: true so Render generates a secure random value automatically.
## YYYY-MM-DD — Phase name

### What AI did
### What the human checked
### What broke
### How it was fixed
-->
