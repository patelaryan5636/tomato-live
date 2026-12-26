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
---

## 2026-12-21 — P1 Auth + P7 Eval hook

### What AI did
- Audited the live Neon schema against the spec: all 7 tables, both partial unique indexes on offers, all foreign keys and CHECK constraints confirmed present. No schema gaps found — no new migration needed.
- Created `src/modules/auth/schema.js`: Zod register/login schemas. Role enum is `customer|restaurant|rider` — 'admin' is not in the enum, so any attempt to register as admin is rejected at validation with a 400 before it even reaches service code.
- Created `src/modules/auth/jwt.js`: `signToken()` (7-day), `signEvalToken()` (30-day for eval), `verifyToken()`.
- Created `src/modules/auth/service.js`: `register()` runs user insert + riders row insert in a single transaction; `login()` uses bcrypt.compare; `seedAdmin()` is idempotent (checks for existing admin first, inserts only if none).
- Created `src/modules/auth/routes.js`: rate-limited (20/15 min) register and login endpoints.
- Created `src/middleware/authenticate.js`: `authenticate` reads Bearer token or ?token= query param; `requireRole()` returns role-check middleware; `requireOwnerOrAdmin()` accepts a function to extract owner ID.
- Created `src/modules/eval/schema.js`, `service.js`, `routes.js`: POST /api/eval/actors seeds all three actor types in one transaction with 30-day tokens.
- Wired auth and eval routes into `src/app.js`; added `seedAdmin()` call in `src/server.js` after migrations.
- Created `tests/helpers/testDb.js`: creates a fresh PostgreSQL schema per test run, overrides the shared db module's query/connect functions so all service code uses the test schema; tears down (DROP SCHEMA CASCADE) after tests.
- Created `tests/helpers/testApp.js`: builds a minimal Express app after testDb.setup() has already patched the db module.
- Created `tests/auth.test.js`: 19 tests across register, login, JWT middleware, requireRole.
- Created `tests/eval.test.js`: 11 tests covering shape, counts, token expiry, DB rows, role in JWT, validation errors, no-auth requirement.
- Fixed Jest config: removed `runInBand` from jest config object (it's a CLI flag only); kept `testTimeout: 30000`.

### What the human checked
- (pending — Aryan to review test output and confirm)

### What broke
- First testApp.js design used monkey-patching inside `buildTestApp()` after route files were already loaded — routes held stale db references. Redesigned: `testDb.setup()` now patches the db module object's exported functions directly (Node module cache means all existing references to `db.query` and `db.connect` pick up the new functions immediately).
- `runInBand: true` in Jest config object caused a validation warning — Jest only accepts this as a CLI flag (`--runInBand`). Removed from config.

### Test results
- auth.test.js: 19/19 passed
- eval.test.js: 11/11 passed
- Total: 30/30 passed, 0 failed

### Decisions made
- Tests use an isolated PostgreSQL schema (not a separate database) so no second Neon database is needed. Each test suite gets schema `ts_<timestamp>_<random>` and it's dropped after the suite finishes.
- bcrypt SALT_ROUNDS=12 for real users, 10 for eval seeding (speed matters when seeding 200 riders).
- Eval route is always mounted in the test app regardless of ENABLE_EVAL env flag, because tests must be able to exercise it.

---

## 2026-12-21 — Pre-P2 safety audit

### What AI checked
1. **Test isolation**: Confirmed `TEST_DATABASE_URL` was empty → tests fell back to `DATABASE_URL` (production `neondb`). The spec forbids this. Neon free tier has only one database per project; creating a separate schema inside the same database is not sufficient isolation.
2. **trust proxy**: Confirmed `app.set('trust proxy', …)` was missing from `src/app.js`. Render places a load-balancer in front of all web services; without trust proxy, `req.ip` is the proxy's internal IP, so `express-rate-limit` treats every user as one client.

### What AI fixed
1. `tests/helpers/testDb.js` rewritten with two hard-exit guards:
   - Guard 1: exits if `TEST_DATABASE_URL` is empty or unset, with clear instructions to create a Neon branch.
   - Guard 2: compares hostnames of `TEST_DATABASE_URL` and `DATABASE_URL`; exits if they match (same Neon endpoint = same cluster, different schema is not enough).
   - Both guards print a boxed error message so the problem is obvious at a glance.
2. `src/app.js`: added `app.set('trust proxy', 1)` immediately after `express()` construction, before any middleware.

### What broke
- Nothing broke. Both fixes are additive (a new guard and a one-line config). App loads cleanly.

### What the human must do before tests can run again
- Go to console.neon.tech → project → Branches → New Branch → name "test", base "main", untick "Copy data".
- Copy the connection string from the new branch.
- Paste it as `TEST_DATABASE_URL=` in `.env`.
- Tests will then create isolated schemas inside the test branch and clean up after themselves.

---

## 2026-12-22 — P2 Orders

### What AI did
- Created `src/modules/orders/schema.js`: Zod schemas for create (restaurant_id/restaurantId alias, items, drop) and status update (enum of valid target statuses).
- Created `src/modules/orders/service.js`: full idempotency in one transaction using INSERT…ON CONFLICT DO NOTHING; state machine with SELECT…FOR UPDATE row lock; formatOrder() ensures id/status/total at top level; capacity release on DELIVERED/CANCELLED.
- Created `src/modules/orders/routes.js`: three endpoints, dispatch stub called after commit.
- Wired `/api/orders` into `src/app.js` and `tests/helpers/testApp.js`.
- Created `tests/orders.test.js`: 44 tests across create, idempotency, 20-concurrent race, GET visibility, 10 legal transitions, 15 illegal transitions, 2 capacity-release checks.

### What broke (and how fixed)
1. `READY→CANCELLED by customer/restaurant` returned 403 instead of 409. Root cause: the first version checked `actorAllowed` (role match) and returned 403 on failure. The spec says "Anything else: 409" — the transition simply doesn't exist for that role, so it's 409. Fixed: renamed to `rolePermitted`; if the role isn't in the allowed list → 409 `INVALID_TRANSITION`.
2. `PLACED→ACCEPTED by customer` and `READY→PICKED_UP by customer` test expectations were wrong (expected 403, correct answer is 409). Updated test names and expectations to match the spec.
3. `assignRider()` test helper did `active_count + 1`, which hit the CHECK constraint when multiple tests reused the same rider row. Fixed: reset active_count to 0 before setting to 1.

### Test results
- orders.test.js: 44/44 passed
- eval.test.js:   11/11 passed
- auth.test.js:   19/19 passed
- Total: 74/74 passed, 0 failed

### Decisions made
- Role-not-permitted returns 409 (spec: "Anything else: 409"). 403 is only for identity failures (wrong restaurant owns the order, unassigned rider trying to pick up).
- `onDispatch` is a callback argument to `updateOrderStatus()` so P4 can swap in the real BullMQ call from routes.js without touching service.js at all.
- Dispatch enqueue happens after `COMMIT` completes, never inside the transaction (spec requirement).

---

## 2026-12-22 — Prompt 4: Payments webhook

### What AI did
- Created `src/modules/payments/service.js`: `verifySignature()` (parses header, checks ±300s, HMAC-SHA256, timingSafeEqual) and `processPayment()` (5-step transaction: order exists check + FOR UPDATE, idempotency INSERT, amount check, PAID update, event log).
- Created `src/modules/payments/routes.js`: POST /api/payments/webhook; reads req.rawBody; delegates to service.
- Created `scripts/pay.js`: signs and sends a test webhook from the command line.
- Wired `/api/payments` into `src/app.js` and `tests/helpers/testApp.js`.
- Created `tests/payments.test.js`: 16 tests across valid, duplicate, 6 signature failure variants, amount mismatch, restaurant accept gate.

### What broke (and how fixed)
- First run: "unknown order_id in webhook" test returned 500 instead of 404. Root cause: `INSERT INTO webhook_events (order_id …)` fired the FK constraint before the service had a chance to check whether the order exists. Fix: moved `SELECT … FOR UPDATE` on the order to step 1, before the INSERT. The FK violation now never fires; the service returns 404 cleanly.
- After the fix, the duplicate-event path needed the order row to still be there. Because step 1 uses FOR UPDATE and we ROLLBACK on duplicate detection, the row is released cleanly — no deadlock.

### Test results
- payments.test.js: 16/16 passed
- orders.test.js:   44/44 passed
- eval.test.js:     11/11 passed
- auth.test.js:     19/19 passed
- Total: 90/90 passed, 0 failed

### Decisions made
- `req.rawBody` is captured by the global `express.json({ verify: … })` callback already in place from P0 — no separate `express.raw()` route needed.
- Other event types (not `payment.succeeded`) are acknowledged silently with `{received:true,duplicate:false}` — no error, no DB write.
- scripts/pay.js reads WEBHOOK_SECRET from .env automatically; BASE_URL can be overridden to target Render.

---

## 2026-12-22 — Prompt 4 edge case audit

### What AI checked
Reasoned through each of 5 edge cases against the current service.js and routes.js code before writing any tests.

1. **Wrong-amount event must not save event_id**: Confirmed correct — the ROLLBACK in step 3 undoes the INSERT from step 2. Test proves it: wrong amount → 422, then same event_id with correct amount → 200 (not treated as duplicate).
2. **Unknown order_id never returns 500**: Already fixed in the previous session. The SELECT FOR UPDATE in step 1 throws createError(404) before any FK-violating INSERT. Test proves the error envelope format is correct (has `error.code`, `error.message`, `error.details`).
3. **Unsupported event type never returns 500**: Routes.js returns `{received:true}` early for `type !== 'payment.succeeded'`. Two sub-cases tested: valid data (→ 200, order stays PENDING) and missing data with unknown type (→ 400 from validation guard). Neither is 500.
4. **Second payment with new event_id on already-PAID order**: Step 4 has `if (order.payment_status !== 'PAID')` guard. The new event_id gets inserted into webhook_events (it's a different id), the UPDATE is skipped, COMMIT succeeds. Test verifies: 200 returned, payment_status still PAID, exactly 1 PAYMENT_RECEIVED in order_events.
5. **Re-serialized body rejected**: Routes.js passes `req.rawBody` (raw bytes Express received) to `verifySignature`. If the client signs compact JSON but sends pretty-printed JSON, the bytes differ → HMAC mismatch → 401. Test proves it.

### What broke
Nothing — all 5 cases passed on first run. Code was already correct for all 5. Tests are added as proof.

### Test results
- payments.test.js: 22/22 passed (was 16, added 6 edge case tests)
- orders.test.js:   44/44 passed
- eval.test.js:     11/11 passed
- auth.test.js:     19/19 passed
- Total: 96/96 passed, 0 failed

---

## 2026-12-22 — Prompt 5: Rider locations

### What AI did
- Created `src/modules/riders/schema.js`: Zod `{lat,lng}` with range checks; passthrough for extra fields.
- Created `src/modules/riders/routes.js`: POST location (rider-only, ownership, Redis-only, 204); GET offers (rider/admin, PENDING+unexpired, correct shape); accept stub (501).
- Updated `src/server.js`: added `startOfflineSweeper()` using `setInterval` + `timer.unref()`; interval configurable via `SWEEPER_INTERVAL_MS`; zero Postgres queries inside the function.
- Wired `/api/riders` into `src/app.js` and `tests/helpers/testApp.js`.
- Created `tests/helpers/testRedis.js`: lightweight test-only Redis client with finite retries and lazyConnect to prevent Jest hang.
- Created `tests/riders.test.js`: 25 tests across 5 groups.

### What broke (and how fixed)
- **Jest hung silently** on first run. Root cause: the shared `src/redis/index.js` module uses `maxRetriesPerRequest: null` (required by BullMQ). When tests imported it directly, the persistent retry loop prevented Jest's `--forceExit` from killing the process within the timeout. Fix: created `tests/helpers/testRedis.js` with `maxRetriesPerRequest: 3` and `lazyConnect: true`; `disconnect()` calls `quit()` cleanly in `afterAll`. The shared production module is untouched.
- **Previous shell commands hung** because zombie Node processes from earlier failed runs were holding terminal stdin. Solved by using `control_pwsh_process` (background terminal) for test runs.

### Test results
- riders.test.js:   25/25 passed
- payments.test.js: 22/22 passed
- orders.test.js:   44/44 passed
- eval.test.js:     11/11 passed
- auth.test.js:     19/19 passed
- Total: 121/121 passed, 0 failed

---

## 2026-12-22 — Prompt 6: Dispatch takeover

### What AI did
- Copilot took over phase 6 and read `.kiro/steering/project_spec.md`, `docs/PROGRESS.md`, and this log before changing the dispatch code.
- Ran the dispatch baseline: 19/19 passed in 49.352 s; the 50-accept test logged 13.652 s. This did not reproduce the three timeout failures reported at handoff. The workspace `dispatch_out.txt` was interrupted by Ctrl-C and contained no completed failure report.
- Reduced `acceptOffer()` from 7 to 4 database round trips by locking ORDER → RIDER → OFFER through ordered CTEs and combining all successful writes into one statement.
- Reduced offer-creation transactions from 6 to 5 database round trips, while keeping row locks, active-count plus live-pending-offer capacity, and the partial unique index protections.
- Added dispatch-round tracking, a same-order worker race test, cancellation expiry coverage, startup rebuild coverage, a no-Postgres safety-net test, capacity-release-once coverage, and 180-second race/safety-net/dispatch-cleanup timeouts.
- Hardened dispatch `afterAll` cleanup with nested `finally` blocks, closed shared Redis clients, and made the test database helper fail explicitly if checked-out pool connections remain.
- Wired the POST accept route to the real transaction and updated the obsolete 501 test to verify real acceptance. Added an exact response-key assertion for GET offers.
- Added `.github/workflows/test.yml` with PostgreSQL and Redis services; pushes to any branch trigger all tests.
- First full run found the old riders test still expected a 501 stub; it also sent a non-UUID fake offer id and received a DB UUID error. Replaced that stale expectation with an actual READY order and valid offer acceptance; the test was not removed or weakened.
- Final validation: dispatch tests 24/24; full suite 145/145 across 6 suites in 146.081 s; both race tests passed in each of 3 runs. The 50-accept timings were 3.666 s, 3.626 s, and 3.738 s; the capacity-2 tests also passed all three runs. JavaScript syntax, workflow YAML, pool cleanup, and absence of open Redis handles were checked.

### What the human checked
- Pending — Aryan should review the final diff and GitHub Actions run after push.

### What broke
- The existing riders test asserted the phase-5 placeholder returned 501 after phase 6 had already replaced that route. It failed with 500 because its fake offer id was not a UUID.

### How it was fixed
- Changed the test to create a valid READY order and pending offer, then assert that the endpoint returns 200 with that order assigned to the rider. The full suite then passed.

### Decisions made
- Only the BullMQ worker performs dispatch. The HTTP status route only records READY in Redis and enqueues a worker job after the order transaction commits.
- `dispatch_round` is persisted so a rider is skipped for an order only within the current round; the partial unique indexes remain unchanged.
- The normal test timeout remains 30 seconds; long race, safety-net, and dispatch cleanup cases opt into 180 seconds individually.

---

## 2026-12-22 — GitHub Actions environment validation failure

### What AI did
- Inspected failed workflow run `51076550905` and its test-step logs.
- Found environment validation stopped Jest before any tests ran: `LLM_BASE_URL: Invalid url`.
- Removed only the empty `LLM_BASE_URL` entry from `.github/workflows/test.yml`. The value is optional; when no LLM endpoint is configured, it must be absent rather than set to an empty string.
- Kept the live-database test guard and all tests unchanged.

### What the human checked
- Pending — owner can review the new workflow run after push.

### What broke
- CI passed `LLM_BASE_URL=""`; the Zod config treats a present value as a URL and rejects an empty string. This is separate from the `TEST_DATABASE_URL` safety guard.

### How it was fixed
- Omitted the unused optional variable from the workflow environment. `LLM_API_KEY` remains empty, so AI calls are not enabled in CI.

## 2026-12-22 — Prompt 7: Order tracking

### What AI did
- Copilot took over phase 7 and read `.kiro/steering/PROJECT_SPEC.md`, `docs/PROGRESS.md`, and this log before making changes.
- Added the tracking SSE endpoint with an authorized snapshot, live `status`, `rider_location`, and `eta` events, a 15-second heartbeat, Redis Pub/Sub, and unsubscribe cleanup on disconnect.
- Wired status changes, rider assignment, and Redis-only location pings to publish tracking events. Mounted the endpoint in production and test apps and added subscriber shutdown cleanup.
- Added Haversine-based straight-line ETA calculations using the spec's 1.3 route factor and 20 km/h rider speed.
- Added `public/track.html`, a small fetch-streaming demo that displays events and plots the rider, restaurant, and destination on an SVG map.
- Added four tracking integration tests, including access denial for a different customer and a check that a rider move reduces ETA.

### What the human checked
- Pending — Aryan should review the final diff, run the demo against a local test order, and decide whether the zero-prep assumption matches the intended demo data.

### What broke
- During review of the initial wiring, `src/app.js` had a duplicate `path` import that would have caused a syntax error. It was removed before running tests; no test failures occurred.

### How it was fixed
- Kept the existing `path` import and used it for static-file serving. All four tracking tests and the full suite then passed.

### Decisions made
- The existing order schema has no prep duration or remaining-prep value. Since dispatch begins at READY, ETA currently uses zero remaining prep minutes; this is returned in the ETA payload and documented in `docs/PROGRESS.md`.
- The demo uses `fetch` with the Authorization header rather than putting the JWT in the URL.
- At the original handoff, no commit or push was made because Aryan asked to push himself. A later follow-up requested a verification update and commit/push; that work is recorded below.

### Test results
- `npm.cmd test -- --runInBand tests/tracking.test.js`: 4/4 passed.
- Final `npm.cmd run test:run`: 149/149 passed across 7 suites in 262.893 s (after cleanup hardening).
- Node syntax checks, demo inline-script syntax check, and `git diff --check` passed.

## 2026-12-22 — SSE verification follow-up

### What AI did
- Rechecked the SSE route and app middleware. The route calls `flushHeaders()` before writing its snapshot; it sets `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, and `X-Accel-Buffering: no`. The app has no compression or response-buffering middleware.
- Expanded `tests/tracking.test.js` to request `Accept-Encoding: gzip` and assert the SSE headers are received, no `Content-Encoding` is applied, and the snapshot arrives. The query-token case asserts there is no Authorization header.
- Changed the live status test to transition READY → PICKED_UP and assert a status-triggered ETA event recalculates to the rider-to-customer route. The rider-location test also verifies an ETA event follows a location update.

### What broke
- No implementation defects were found; the requested behaviors were already present. A first attempt to spy on Node's `ServerResponse.prototype.flushHeaders` did not observe Express's response method through the test harness and failed. That brittle spy was removed; the tests assert the actual received headers and snapshot instead.

### Test results
- `npm.cmd test -- --runInBand tests/tracking.test.js`: 4/4 passed.
- `npm.cmd run test:run`: 149/149 passed across 7 suites in 308.101 s.

## 2026-12-22 — Prompt 8: AI support and delay reporting

### What AI did
- Read `.kiro/steering/PROJECT_SPEC.md` and `docs/PROGRESS.md`, then added the customer support endpoint and admin delay report.
- Enforced customer ownership in the server before loading tool context or contacting the model. Added only read-only tools for the order, event timeline, rider location availability, and code-computed delay reason. Model tool calls are bound to an opaque per-request order reference.
- Added the OpenAI-compatible chat-completions client using the existing `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL` settings. Each attempt now has a 12-second timeout and retries once on timeout, HTTP 429, or HTTP 5xx.
- Kept customer data out of model requests: the raw question is mapped to a generic intent, order and rider IDs are not sent, timeline actor/data fields are omitted, and rider coordinates are reduced to location availability and last-ping age.
- Added data-backed fallback answers for missing configuration, model failures/timeouts, prompt-override attempts, empty replies, and model replies naming a conflicting status. The fallback describes the database status in plain language and states the delay reason in plain words.
- Added code-based classifications for all eight specified delay reasons and admin-only `GET /api/admin/delays`. Added support route-only rate limiting and updated the OpenAPI contract.
- Added mocked-model tests for tool use and fallback/security behavior, plus pure classifier cases for every reason.

### What the human checked
- Pending — Aryan should review the delay classification rules and verify the configured model endpoint before enabling it.

### What broke
- After the model-tool test fixture was changed to include an assigned rider for the location-privacy check, its expected model sentence still said that no rider was assigned. The focused test caught the stale expectation.

### How it was fixed
- Updated the mocked model answer to match the assigned-rider fixture. No production behavior was changed for that test failure.

### Decisions made
- The support model never receives the raw customer question or precise order/rider identifiers or coordinates. It receives a generic intent and the minimum redacted facts needed to phrase a status update.
- `RIDER_OFFLINE` follows the spec's 60-second location timeout. `IN_TRANSIT_DELAY` compares elapsed time with the straight-line pickup-to-customer ETA and allows a 5-minute grace period; other delay codes follow payment, order, and offer states.
- The original live Gemini support-flow check exceeded the seven-second total deadline and would have used the fallback. A separate diagnostic using synthetic order facts and the same tool definitions returned a response after being given more time. The configured model is `gemini-3.5-flash-lite`; no real customer data was used. Automated model requests remain mocked.

### Test results
- `npm.cmd test -- --runInBand tests/support.test.js`: 16/16 passed.
- `npm.cmd run test:run`: 165/165 passed across 8 suites in 157.553 s.
- JavaScript syntax checks, OpenAPI YAML parsing, and `git diff --check` passed.

## 2026-12-23 — P8 reliability follow-up

### What changed
- Increased the per-attempt model timeout to 12 seconds and added one retry for request timeouts, HTTP 429, and HTTP 5xx responses. Other failures are not retried.
- Updated fallback wording so it includes a readable order status plus the actual status code and a plain-language delay explanation.
- Kept model errors sanitized: API keys and provider response bodies are not included in logs or thrown error messages.

### Validation
- Added focused retry coverage for timeout, HTTP 429, and HTTP 503.
- `npm.cmd test -- --runInBand tests/support.test.js`: 19/19 passed.
- `npm.cmd run test:run`: 168/168 passed across 8 suites in 165.82 s.
- The updated live Gemini support flow completed in two model requests and returned a synthetic-data answer. The earlier 7-second total timeout had failed this flow; the 12-second per-attempt setting completed it. No customer data was used.
- `node -c` checks and `git diff --check` passed.

### Model choice
- `LLM_MODEL=gemini-3.5-flash-lite` (configured Gemini Flash-Lite model; verified against the current endpoint).

## 2026-12-23 — Phase 9 Simulator

### What AI did
- Added `scripts/simulate.js` to seed eval actors, post rider locations, create idempotent orders, sign payment webhooks, move restaurant/order state forward, poll and accept offers, and deliver orders.
- Added configurable load pacing and API-only reporting for assignments, observed active rider capacity, assignment latency, and errors. The default offer poll interval is 5 seconds to reduce request pressure on free hosting.
- Added the `simulate` npm script and README instructions for local and live-link runs, including the persistent test-data warning.
- Batched actor creation because the initial 210-actor setup exceeded the script's initial 10-second request timeout when the eval endpoint performed hundreds of sequential SQL queries.
- Changed BullMQ job IDs from colon-delimited to hyphen-delimited after the local run exposed BullMQ's `Custom Id cannot contain :` rejection.
- Corrected ignored-offer tracking to ignore a specific offer ID until expiry; the first implementation ignored only one poll and then accepted that same offer.
- Updated `docs/PROGRESS.md` with actual run results and the Redis request-quota limitation.

### What the human checked
- The user authorized running the local API against the configured remote test services. The user has not yet reviewed the code diff.

### What broke
- PowerShell blocked `npm` because its script execution policy disallows `npm.ps1`; invoking `npm.cmd` worked.
- Initial simulation reported zero assignments because BullMQ rejected dispatch and expiry job IDs containing `:`. Changed them to hyphen-delimited IDs.
- The corrected run reached the Upstash 500,000-request limit and returned HTTP 500 errors. The quota prevented a clean full-load validation and prevented confirming offer expiry/re-dispatch in that run.

### Validation
- `tests/eval.test.js`: 11/11 passed after batching eval actor inserts.
- `node --check` passed for the simulator, eval actor service, and queue module.
- `npm.cmd run simulate -- --help` passed and showed the supported flags.
- `git diff --check` passed.
- Local API run command: `npm.cmd run simulate -- --base-url http://localhost:3000 --riders 100 --orders 300 --minutes 2`.

### Actual simulator output
```text
Simulation results
Orders created: 300
Assigned: 72
Delivered: 72
Double assignments: 0
Capacity violations: 0
Average assignment time: 98.72 s
p95 assignment time: 150.48 s
Error count by status code: 500=43
Offers deliberately ignored: 8
Sample errors:
  500: An unexpected error occurred
  500: An unexpected error occurred
  500: An unexpected error occurred
```

### P11 follow-up: simulator exit correctness and safe load validation
- The previous run was not a successful load test: 43 HTTP 500 responses occurred and only 72 of 300 created orders were delivered, but the simulator exited 0 because it checked only assignment and capacity violations.
- Changed the simulator to exit nonzero for API errors, incomplete creation/readback/delivery, double assignments, or rider-capacity violations; updated README behavior and added a local mock-server regression test for undelivered orders.
- Targeted validation: simulator and eval tests passed, 12/12; `npm.cmd run simulate -- --help` passed.
- Full suite passed: 169/169 tests across 9 suites in 163.295 s. Simulator and eval syntax checks plus `git diff --check` passed.
- The isolated `TEST_DATABASE_URL` is configured, reachable, and distinct from `DATABASE_URL`. The only configured Redis endpoint is remote: PING works, but `SELECT 1` is rejected; no local Redis, Docker, or installed WSL is available.
- Do not run a full load against that potentially shared Redis: application startup clears/rebuilds the global `dispatch:pending` key. A clean full-scale run still requires a dedicated test Redis endpoint or explicit confirmation that the configured endpoint is test-only.

### P11 follow-up: dispatch queue backlog and successful full-scale validation
- The user confirmed the configured remote Redis is dedicated to testing. Ran the simulator against that Redis and a fresh isolated schema in `TEST_DATABASE_URL`.
- The first simulator run with corrected exit checks created/fetched 300 orders but assigned/delivered only 101; 199 remained READY, with no HTTP errors. Diagnostics showed 6,978 waiting BullMQ jobs and 9,366 repeated safety-net enqueue attempts across 63 sweeps. The sweeper used round 0 and generated a new timestamp-based job ID every time, so it repeatedly queued duplicate work faster than workers could drain it.
- Fixed the queue cause: the current dispatch round is kept in a Redis hash; the sweeper reads it without querying Postgres when the pending set is empty; BullMQ jobs use a stable order/round ID and are removed after completion/failure; retries wait three seconds before moving to the next round. Added dispatch tests for round-aware sweeps and the empty-sweep no-Postgres invariant.
- Successful rerun: 100 riders, 300 orders over two minutes, with a 180-second drain. Created/fetched 300; assigned/delivered 300; 0 undelivered, double assignments, or capacity violations; 30 ignored offers; no API errors; average assignment 18.77 s, p95 54.97 s.
- Queried the isolated database after the run: 300 orders were `DELIVERED` and 30 offers were `EXPIRED`, confirming the ignored offers timed out and were re-dispatched.
- Full validation after the queue fix: `npm.cmd run test:run` passed 170/170 tests across 9 suites in 157.958 s. Both dispatch race tests passed in three repetitions; 50-accept runs logged 3.722 s, 3.779 s, and 3.642 s, and each 20-order/capacity-2 run passed.

## 2026-12-23 — Contract hardening

### What AI did
- Updated `src/modules/orders/schema.js` to canonicalize supported order aliases and item/drop variants before validation and idempotency hashing.
- Updated `src/modules/riders/schema.js` to accept `latitude`/`longitude` location aliases.
- Updated `src/modules/orders/schema.js` to accept case-insensitive status values.
- Updated `src/middleware/errorHandler.js` to detect malformed JSON syntax and return `400 MALFORMED_JSON` with the standard error envelope.
- Added contract tests for order aliases, drop aliases, item quantity/price aliases, unknown-field handling, lowercase status, malformed JSON, rider-location aliases, expired offers, and cross-rider offer acceptance.
- Updated `docs/openapi.yaml` request schemas and accept response documentation.

### What broke
- No implementation break was found during the targeted or full-suite runs.

### How it was fixed
- Added Zod preprocessing to normalize aliases before service code receives the request body.
- Canonicalized the order body into one shape for validation, idempotency hashing, and persisted items.
- Added explicit `SyntaxError`/`entity.parse.failed` handling ahead of the generic 500 fallback in the central error middleware.

### Validation
- `npm.cmd test -- --runInBand tests/orders.test.js tests/riders.test.js`: 76/76 passed.
- `npm.cmd test -- --runInBand tests/riders.test.js`: 28/28 passed.
- `npm.cmd run test:run`: 178/178 passed across 9 suites in 270.391 s.
- `git diff --check`: passed.

### Human checked
- Pending — Aryan should review the final alias normalization, idempotency behavior, and documentation diff.

## 2026-12-23 — Phase 10 Bonus features

### What AI did
- Added a shared rate-limit error handler that emits the existing error envelope and a `Retry-After` header; left limiting attached only to register, login, and support/ask.
- Added surge-state calculation using live READY/unassigned orders and online riders with spare capacity. Dispatch expands through 5, 8, or 12 km by pressure and prioritizes the oldest dispatchable order.
- Added a migration index for READY/unassigned FIFO selection, `GET /api/admin/bonus-status`, and `surge_level` in tracking snapshots.
- Added batch eligibility checks at offer creation and acceptance. A second order must be within 1 km pickup distance and have delivery direction within 45 degrees; capacity and the two-order maximum remain enforced.
- Added focused API/integration coverage, updated OpenAPI, and documented live judge checks in README.

### What broke and how it was fixed
- Initial dispatch tests exposed test-fixture problems: new cases passed a returned row instead of its UUID, and accepted fixture orders remained assigned between batching tests. Tests now pass UUIDs and clean up assigned fixtures so they do not contaminate the existing capacity race.
- The first batching rejection result was collapsed to `ALL_TRIED` after all riders were checked. Dispatch now preserves `BATCH_INCOMPATIBLE`/`BATCH_LIMIT` when no candidate can be offered.

### Validation
- Rate-limit/auth, dispatch/race, and tracking suites: 56/56 passed.
- Full suite: 186/186 passed in each of three consecutive runs across 9 suites.
- 50 concurrent accepts and the 20-order/capacity-2 race both passed in all three full runs.
- OpenAPI YAML parsed; changed JavaScript syntax checks and `git diff --check` passed.

### Human checked
- Pending — Aryan should review the live surge thresholds, batching rules, and final docs/code diff.

## 2026-12-23 — Judge-safe rate-limit thresholds

### What AI did
- Split auth throttling: login is capped at 30 requests per IP per 15 minutes with successful responses skipped; registration is capped at 300 per IP per 15 minutes.
- Changed support throttling to 60 requests per authenticated customer per 15 minutes and moved authentication/role checks ahead of its limiter.
- Kept the shared 429 error envelope and `Retry-After` header behavior.
- Updated README and progress instructions: 31 wrong-password logins from one IP within 15 minutes trigger the login 429; successful logins do not count.
- Added tests for the exact failed-login threshold, 301st registration request, 61st support request, support per-user isolation, 429 shape/header, and unmetered endpoints.

### What broke
- No implementation or test failures in targeted auth/support validation.

### Validation
- `npm.cmd test -- --runInBand tests/auth.test.js tests/support.test.js`: 41/41 passed.
- `npm.cmd run test:run`: 188/188 passed across 9 suites in 207.639 s, including dispatch race tests.
- `git diff --check` and changed-JavaScript syntax checks passed.

### Human checked
- Pending — Aryan should review the revised thresholds and judge instructions.

## Live simulator dispatch investigation

### What AI did
- Added per-step success/failure counts to `scripts/simulate.js` for order creation, rider locations, payment webhooks, restaurant accept/ready, offer polling/acceptance, pickup, and delivery.
- Made valid HTTP status insufficient by itself for workflow success: expected response fields are checked, any failed step sets a nonzero exit code, and the first failing response body is printed with known credentials redacted.
- Added a mock-server regression for a webhook returning HTTP 200 with `received: false`, including verification that a known webhook secret is not printed. Updated simulator instructions in README and the progress log.
- Checked the live health endpoint (200) and unauthenticated bonus-status endpoint (401). Inspected `render.yaml`, production startup, dispatch worker startup, simulator coordinates/timing, and configured search radius without printing environment secrets.

### Findings and limits
- `render.yaml` declares the Render Key Value connection string and `noeviction`; actual deployed values and policy are not accessible from the repository. The local webhook secret matches the documented default, but the live secret cannot be compared without dashboard access.
- The production `server.js` startup invokes `startWorker()`, but also rebuilds the global dispatch set before listening. The local environment targets remote DB/Redis services, and no isolated local DB or Redis is available, so running production startup or a simulator against the shared live services would risk altering active dispatch state and was not done.
- The supplied sample order status and payment status were placeholders. Therefore the exact live failure point/root cause is not yet confirmed. The new simulator output is intended to identify it on a safe controlled rerun.

### Validation
- `npm.cmd test -- --runInBand tests/simulator.test.js`: 2/2 passed.
- `npm.cmd run test:run`: 189/189 passed across 9 suites, including dispatch race coverage.
- `node --check` passed for the simulator and simulator test; `git diff --check` passed.

### Human checked
- Pending — share the actual non-secret order/payment statuses and first-step diagnostics from a controlled run if the failure persists.

## 2026-12-23 — Live-only dispatch diagnostics

### What AI did
- Added an admin-only `GET /api/admin/dispatch-debug` endpoint with worker readiness, BullMQ waiting/active/delayed/failed counts, fresh Redis rider count, pending dispatch-set size, Redis server version, and read-only GEOSEARCH/Lua probes. Added its OpenAPI schema and README interpretation guide.
- Changed worker startup logging to wait for BullMQ's ready event; added per-job receipt, no-rider, offer-created, job-failure, and Redis connection-error logs.
- Centralized BullMQ connection settings so queue and worker share the same `REDIS_URL`, `maxRetriesPerRequest: null`, `enableReadyCheck: false`, queue name, and explicit prefix. Confirmed the READY callback writes the pending set and enqueues after the PostgreSQL transaction commits. ioredis handles `rediss://` TLS from the URL.
- Reviewed simulator locations: riders are seeded near the restaurants, the default 5 km search radius covers the coordinate spread, longitude/latitude order and km units are correct, and locations refresh every 5 seconds against the 60-second online cutoff.

### Live validation
- The owner reported early live runs assigned 5/300 orders, then 101/300 with 24 HTTP 500 errors on rider-location posts. The live `REDIS_URL` pointed to an Upstash free database whose monthly request quota was exhausted.
- After switching live `REDIS_URL` to Render Key Value, the owner reported a 40-order run with 40/40 delivered, average assignment 6.52 s, p95 32.23 s, and 0 errors.
- The owner also reported a 300-order, 100-rider, 2-minute run with 300/300 delivered, 0 double assignments, 0 capacity violations, average assignment 6.93 s, p95 34.77 s, 30 deliberately ignored offers re-dispatched, and 0 errors.
- Lesson: BullMQ polls Redis constantly, so a pay-per-command free Redis tier is unsuitable for production; use a fixed-price instance.

### Validation
- `npm.cmd test -- --runInBand tests/adminDispatchDebug.test.js tests/simulator.test.js`: 4/4 passed.
- Changed JavaScript syntax checks and OpenAPI YAML parsing passed.
- The dispatch integration suite was attempted but could not complete: the configured Upstash test Redis returned its request-quota error (`max requests limit exceeded`). No additional requests were sent to that service.

### Human checked
- Pending — inspect `GET /api/admin/dispatch-debug` on Render and provide the actual worker/job error lines (without credentials) to confirm whether the legacy Redis version is the root cause.

## 2026-12-23 — Dispatch backlog redesign and eval reset

### What AI changed
- Changed the 5-second dispatch sweeper to check the Redis 60-second rider freshness window before reading pending orders. With zero fresh riders, it returns without querying Postgres or enqueueing jobs.
- When riders are fresh, it selects READY unassigned pending orders oldest-first and enqueues no more than two jobs per fresh rider per tick.
- Removed worker-side NO_RIDER self-retries. A no-rider job exits and leaves its order pending for a later sweep; all-tried jobs advance the dispatch round. Completed/failed dispatch jobs are retained only up to 100, and completed IDs are removed before a future retry in the same round.
- Expired offers are also returned to the pending set without direct queue insertion, keeping the bounded sweeper as the sole producer of offer-order jobs.
- Added safe used-memory metrics to admin dispatch debug output.
- Added admin-only `POST /api/admin/reset`, requiring `ENABLE_EVAL=true` and exactly `{"confirm":"RESET"}`. It pauses the queue and worker, waits for active jobs, deletes eval-owned rows in a transaction (never the admin user), obliterates queue data, clears rider/dispatch Redis keys, and resumes processing. Updated OpenAPI and added endpoint and service tests.

### What broke
- The previous sweeper queued every pending order every five seconds, regardless of rider availability. In addition, each NO_RIDER worker job created another retry job. The live symptom was 608 READY orders in `dispatch:pending`, queue waiting increasing from 658 to 695 in eight seconds with 10 active workers, and zero fresh riders. Together these two retry paths could keep multiplying queue work and let old work delay new orders.
- The previous queue defaults were not effective for offer jobs because each job overrode them with `removeOnComplete: true` and `removeOnFail: true`. The new per-job retention uses bounded counts.

### Validation
- `npm.cmd test -- --runInBand tests/dispatchSweeper.test.js tests/dispatchWorker.test.js tests/adminDispatchDebug.test.js tests/adminReset.test.js`: 9/9 passed; the reset test used the isolated test database, retained the admin, and emptied the requested eval tables.
- An initial standalone reset test emitted a `TLSWRAP` open-handle diagnostic from the remote test DB connection; the grouped rerun completed without that diagnostic.
- Changed JavaScript syntax checks and `git diff --check` passed.
- The full test suite and three dispatch-race repetitions were not run: the configured Upstash test Redis had already returned `max requests limit exceeded`, and no further traffic was sent to it.

### Human instruction
- No commit or push was made, per request.

## 2026-12-23 — Dispatch throughput and instrumentation

### What AI changed
- Replaced normal rider offer polling's PostgreSQL query with a per-rider Redis sorted-set cache containing offer/order IDs and expiry scores. Kept PostgreSQL acceptance transactional and wired cache removal for accepted, declined, expired, and cancelled offers.
- Added event-driven dispatch wakeups after READY commits, offer expiry/decline, rider-capacity release, and rider comeback. The scheduler checks rider freshness before pending work, reconciles the queued-job index, and enqueues oldest eligible orders up to the fresh-rider × 2 bound. Stable order/round job IDs and the 5-second safety net remain.
- Batched rider freshness lookups with `ZMSCORE` and made GEO/last-seen updates atomic with Redis Lua.
- Added rolling event-loop, dispatch-job, offers/location request, and DB pool-wait measurements to the admin dispatch-debug endpoint. Kept pool max and worker concurrency at 10 and changed production HTTP logging to skip successful requests.
- Consolidated the offer precheck and READY transition SQL paths. Added simulator timing summaries for READY-to-offer, offer-to-accept, and accept-to-delivery; offer creation is explicitly a first-poll observation estimate.
- Updated OpenAPI, README, and progress notes; added focused cache, scheduler, query-count, metrics, and simulator tests.

### What broke
- The first full run exposed an integration-test spy installed after app route loading, so the scheduler had already captured the unspied queue function. Installed the spy before loading the app and explicitly clear `dispatch:queued` in the fixture to keep runs isolated.
- A rider acceptance test attempted to create multiple PENDING offers for one order, which violates the existing partial unique index. Removed that invalid test; added per-test Redis offer-cache cleanup so the decline assertion does not include an unrelated offer retained by the preceding wrong-rider test.
- The initial dispatch and rider integration run had 3 failing assertions (the two test-isolation issues above plus the invalid multi-pending-offer setup); the focused simulator, scheduler, metrics, cache, and SQL tests passed. A final full-suite result is pending.

### Validation
- Initial full-suite attempt: 207/210 passed; it identified the test issues documented above.
- After fixing the test setup, the full suite passed 210/210 tests across 18 suites, including the dispatch race tests. The explicit cancellation-cache cleanup case was then added and `tests/riders.test.js` passed 31/31.
- Changed JavaScript syntax checks, OpenAPI YAML parsing, and `git diff --check` passed.

### Human checked
- Pending — no production load test or live deployment changes were made as part of this throughput implementation.

## 2026-12-23 — Phase 11 README and judge guide

### What AI wrote
- Replaced the README with the live API and docs links, project summary, Mermaid architecture diagram, local setup, environment variable names without values, and every documented API endpoint.
- Documented request assumptions, SSE endpoint/internal channels/event shapes, double-assignment protection, timeout behavior, location write scaling, bounded queue design, tests/simulator commands, live bonus checks, and free-host sleep/wake limits.
- Added the exact live simulator figures supplied by the user: 300 orders, 100 riders, 2 minutes, 300 delivered, zero double assignments, zero capacity violations, 6.93-second average assignment, 34.77-second p95, and 30 deliberately ignored offers.
- Updated `docs/PROGRESS.md` for Phase 11.

### What broke
- Nothing observed. This was documentation-only; no tests were run.

### What the human checked
- The user supplied the simulator figures. They were copied as given and were not independently rerun. README endpoints and environment variable names were checked against OpenAPI, source route declarations, `.env.example`, the environment schema, direct runtime references, and local `.env` key names only; values were not read or recorded. Owner review remains pending.

## 2026-12-26 — Final verification and cleanup

### What AI did
- Checked that `dispatch_out.txt` and `tests/dispatch_result.txt` have no code or test consumers, then removed both tracked output files.
- Updated `docs/PROGRESS.md` to distinguish implemented phases from those whose current test validation did not pass.
- Recorded the 18-second total AI-support deadline and the cleanup/test outcome without changing source code, API paths, or tests.

### Validation
- Ran `npm.cmd run test:run`: **failed** with exit code 1. 14/18 suites passed and 4/18 failed; 151/211 tests passed and 60/211 failed. Failures were in `tests/support.test.js`, `tests/dispatch.test.js`, `tests/riders.test.js`, and `tests/tracking.test.js`; Redis returned `ERR max requests limit exceeded` (500,000 limit; usage 500,020).
- In `src/modules/support/model.js`, `TOTAL_TIMEOUT_MS` is 18,000 ms and each model attempt has a 12,000 ms timeout. The human has not reviewed this change.

### What the human checked
- None; every item in the supplied checklist was marked NO.

### Pending human checks
- Run/review the full test suite (the AI run above failed due to the Redis quota).
- Open live `/health` and `/docs`.
- Complete one live order from payment through delivery.
- Try AI support on the live link.
- Try the tracking page.
- Read and understand the offer-accept locking code.
- Review the 18-second AI timeout change.

## 2026-12-26 — Live smoke checks

### What AI checked
- `GET /health` returned HTTP 200 with status `ok`; `GET /docs/` served Swagger UI. The deployed tracking page loaded.
- Ran the simulator for one rider and one order. The order was created, its signed test payment webhook was accepted, the restaurant accepted and marked it ready, a rider accepted it, and it was delivered. There were no simulator-reported errors, double assignments, or capacity violations.
- Sent one authenticated live AI-support request. It returned HTTP 200 with an answer, but the answer was fallback-style; a model-generated provider response was not confirmed.
- Opened the authenticated tracking stream for the test order. It returned HTTP 200 and sent a snapshot event.

### Side effects and limits
- The simulator created one rider, one restaurant, one customer, and one delivered test order. It does not clean up after itself; these records remain in the live database. No reset or deletion was performed.
- Payment was simulated with the signed webhook; no real payment provider or charge was used.
- These were AI-run checks, not personal human checks. The previous human-check list remains pending as recorded above.

## 2026-12-26 — Tracking UI follow-up

### What AI checked
- Used the live tracking page's Connect form with a new eval customer and an unpaid PLACED order. The page displayed the initial snapshot and then the CANCELLED status update. Disconnected the stream and cleared the token field.
- Cancelled the test order after checking the UI. The newly created eval actors and cancelled order remain in the live database.

### Security note
- A failed browser-tool selector attempt returned a page snapshot containing the generated eval customer's JWT. The token field was cleared; the token value is not recorded here or in repository files. Treat that token as exposed until it expires. No broad reset or signing-secret rotation was performed.

## 2026-12-26 — AI support live follow-up

### What AI checked
- Created a fresh eval actor set and unpaid order, then sent an authenticated live `POST /api/support/ask` request asking for the order's current status and why it was waiting.
- The endpoint returned HTTP 200 with a non-fallback answer explaining that payment was not confirmed. Its structured fields reported `status: PLACED` and `delay_reason: PAYMENT_PENDING`, consistent with the answer.
- Cancelled the unpaid test order after the check. The new eval actors and cancelled order remain in the live database.

### Validation limit
- This confirms the live endpoint returned a model-style, data-consistent answer rather than its standard fallback. The response does not expose model-provider or tool-call traces, so those internal calls were not independently observed.

## 2026-12-26 — Phase 2 fixes and verification

### What AI changed
- Restricted customer cancellation to the order's owner and restricted PICKED_UP → DELIVERED to the assigned rider. Added tests for cross-customer cancellation in both cancellable states and delivery by another rider; the existing ACCEPTED → READY test still passes.
- Added standard 400 validation for malformed UUID route parameters across order, rider/offer, and tracking routes.
- Added registration latitude/longitude bounds and tests for all out-of-range directions and inclusive boundaries.
- Removed `dispatch_out.txt` and `tests/dispatch_result.txt` after confirming there are no source or test consumers. No dispatch, AI-support, webhook, or bonus implementation was changed; no API paths were changed.

### Validation
- Full suite after fixes 1–2: 18/18 suites, 214/214 tests passed in 265.012 s.
- Focused UUID route tests: 3/3 suites, 91/91 tests passed. Focused auth tests: 1/1 suite, 26/26 tests passed.
- Final `npm.cmd run test:run`: **passed**, 18/18 suites and 223/223 tests in 247.368 s.
- `git diff --check` passed. No commit or push was made.

### What the human checked
- No new personal human checks were reported at the time of this entry. The automated test runs above were performed by AI.

## 2026-12-26 — Human verification update

### What the human checked
- User confirmed these previously pending checks passed:
  - Full test suite result.
  - Live `/health` and `/docs`.
  - One live order from payment through delivery.
  - AI support on the live link.
  - Tracking page.
  - Offer-accept code and its locking.
  - 18-second AI timeout change.

### Note
- This entry records the user's confirmation; no additional human test output or details were supplied.
