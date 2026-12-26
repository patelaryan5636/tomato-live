# PROGRESS

Last updated: 2026-12-26 (Phase 2 fixes and final test verification)

## Phase numbering key
Prompt numbers match the order phases were assigned in chat.
Internal build labels (P0–P11) are kept in the detail sections for cross-reference.

## Status overview

Latest full-suite verification: `npm.cmd run test:run` passed 223/223 tests across 18 suites on 2026-12-26. An earlier same-day run failed after the configured Redis service exceeded its request quota; that result is historical, not the latest verification.

| Prompt | Description | Internal label | Status |
|---|---|---|---|
| 1 | Scaffold: folders, env, migrations, health, Swagger, render.yaml | P0 | ✅ Done |
| 1 | Auth: register, login, JWT, roles, eval hook | P1 + P7 | ✅ Done |
| 3 | Orders: POST /api/orders, GET, state machine, idempotency | P2 | ✅ Done |
| 4 | Payments webhook: HMAC-SHA256, raw body, idempotent | P6 | ✅ Done |
| 5 | Locations: POST /api/riders/:id/location, Redis GEO, offline sweeper | P3 | ✅ Tests pass; coordinate registration bounds validated |
| 6 | Dispatch: BullMQ, offer locks, 30 s expiry, accept, safety-net | P4 | ⚠️ Tests pass; restart recovery and candidate-cap gaps remain |
| — | Tracking: SSE, Redis pub/sub, ETA, heartbeat | P5 | ✅ Tests pass |
| 8 | AI Support: tool calls, ownership, fallback template | P8 | ⚠️ Tests pass; model grounding/location follow-up remains |
| — | Admin & Ops: GET /api/admin/delays, admin cancel rules | P9 | ✅ Tests pass |
| — | Bonus: rate limiting, surge-aware assignment, batch 2 orders to one rider | P10 | ⚠️ Tests pass; live bonus checks remain pending |
| 9 | API load simulator and README usage | P11 | ✅ Implemented and full-scale validated |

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
- **Status:** ✅ Done — latest full suite passed 223/223 (2026-12-26).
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
- **Status:** ⚠️ Implemented and tests pass; restart recovery and the 100-rider candidate cap remain outstanding.
- **Done:**
  - Added `src/queue/index.js` and `src/modules/dispatch/worker.js`: READY orders enter the pending set after commit; the bounded sweeper feeds dispatch jobs, the worker offers to nearby riders, advances rounds after all riders are tried, and expires only offers still `PENDING`.
  - Added `src/modules/dispatch/service.js`: `acceptOffer()` locks ORDER → RIDER → OFFER, is idempotent for the same rider, rejects late accepts with `409 OFFER_EXPIRED`, assigns the rider, changes offer states, updates capacity, and logs the event transactionally.
  - Reduced the accept transaction from 7 database round trips to 4 by grouping ordered row locks into one query and grouping assignment, capacity update, offer updates, and event logging into one query.
  - Reduced the offer-creation transaction from 6 database round trips to 5 by combining the order lock and live-offer check, then guarding the offer insert with live pending-offer capacity.
  - Added `dispatch_round` in `migrations/002_dispatch_rounds.sql`; a rider can be offered the same order again in a later round, but not twice in one round.
  - Added `src/modules/dispatch/sweeper.js` and startup wiring: the Redis pending set is rebuilt once from Postgres; the 5-second scheduler checks for fresh riders before querying pending orders, then queues oldest eligible orders within its per-tick cap.
  - Terminal order transitions now expire pending offers even if nobody accepted them. Assigned rider capacity is decremented once; inconsistent capacity fails the transaction instead of being silently hidden.
  - Wired the real rider accept route; `GET /api/riders/:id/offers` returns only `offer_id` and `order_id`.
  - Added `.github/workflows/test.yml` to run the full suite on every push using PostgreSQL and Redis services.
  - Race and safety-net tests have their own 180-second timeout; dispatch cleanup has a 180-second `afterAll` timeout. The normal Jest timeout remains 30 seconds. Production pg pool max is 10; the isolated test pool is 20 for concurrent races, and test teardown checks for unreleased connections and closes Redis.
- **Initial timing observation:** The reported three dispatch timeouts did not reproduce in the takeover baseline run: 19/19 tests passed in 49.352 s, with the 50-accept test at 13.652 s. The previous `dispatch_out.txt` was interrupted by Ctrl-C and did not contain completed timeout results. The remote-Neon latency concern was still addressed through fewer transaction round trips and explicit race/safety-net timeouts.
- **Validation:**
  - `tests/dispatch.test.js`: 24/24 passed.
  - Both race tests run three times: all six race executions passed. 50 accepts logged 3.666 s, 3.626 s, and 3.738 s; the 20-order capacity test passed each time.
  - After the P11 queue changes, repeated both races three more times: all six executions passed; 50-accept runs logged 3.722 s, 3.779 s, and 3.642 s, and the 20-order/capacity-2 test passed each time.
  - Full suite: 145/145 tests passed across 6 suites in 146.081 s.
  - Final full suite after P11 queue changes: 170/170 tests passed across 9 suites; cleanup completed with no reported pool leaks or open Redis handles.
  - Workflow YAML and JavaScript syntax checks passed; no database pool leaks or open Redis handles were reported.
- **How to test:** `npm.cmd test -- --runInBand`; repeat both races with `npm.cmd test -- --runInBand tests/dispatch.test.js --testNamePattern="50 concurrent accepts|20 orders assigned"`.

---

### Tracking (P5)
- **Status:** ✅ Done — latest full suite passed 223/223 (2026-12-26).
- **Done:**
  - Added `src/modules/tracking/routes.js`: GET `/api/orders/:id/track` authenticates with the existing Bearer or `?token=` middleware and permits only the order's customer, restaurant, assigned rider, or an admin.
  - The SSE stream sends a snapshot after subscribing and re-reading the order, then streams `status`, `rider_location`, and `eta` events. It sends a 15-second heartbeat and unsubscribes Redis listeners on disconnect.
  - Added `src/modules/tracking/pubsub.js`: a shared Redis subscriber fans order-status and rider-location publications out to active streams. Status changes publish after their database transaction; rider assignment and Redis location writes also publish updates.
  - Added `src/modules/tracking/eta.js`: ETA uses straight-line distance × 1.3 at 20 km/h. READY orders route rider → restaurant → customer; PICKED_UP orders route rider → customer.
  - Wired the tracking router into production and test apps; added subscriber cleanup to server shutdown and test database teardown.
  - Added `public/track.html`, a small browser demo that streams with fetch using an Authorization header and draws rider, restaurant, and drop-off markers on a simple SVG map.
- **Decision / assumption:** The schema has no prep-duration or remaining-prep field. READY orders are dispatched only after food is ready, so this implementation uses 0 remaining prep minutes and includes `prep_remaining_minutes: 0` in the ETA.
- **Tests:** 4/4 tracking integration tests passed: flushed SSE headers and snapshot, query-token auth without an Authorization header plus denial for another customer, ETA updates on rider movement and READY → PICKED_UP, and demo-page serving.
- **Validation:** Final full-suite run passed: 149/149 tests across 7 suites in 308.101 s. JavaScript syntax checks, demo inline-script syntax check, and `git diff --check` passed.
- **How to test:** `npm.cmd test -- --runInBand tests/tracking.test.js`; full suite: `npm.cmd run test:run`.
- **Human review:** Pending — Aryan should review the final diff and tracking demo before committing.

---

### AI Support (P8)
- **Status:** ⚠️ Implemented and tests pass; model tool grounding and rider-location answer limitations remain outstanding.
- **Done:**
  - Added `POST /api/support/ask` for customer-only questions, with order ownership checked by the server before any model request.
  - Added four read-only model tools: `get_order`, `get_order_timeline`, `get_rider_location`, and `classify_delay`. Tool requests are bound to a server-side `current-order` reference and cannot fetch another order.
  - Added an OpenAI-compatible chat-completions client using `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL`, with a 12-second timeout per attempt and one retry after a timeout, HTTP 429, or HTTP 5xx.
  - The model receives only a normalized question intent and redacted facts. The raw question, database order/customer/rider IDs, and exact rider coordinates are not sent to the model endpoint.
  - Missing model configuration, request failures/timeouts, prompt-override attempts, empty replies, or replies claiming a conflicting order status return a plain-language template that includes the database order status and code-computed delay reason.
  - Added the eight code-generated delay reasons. Classification uses payment/status/offer state, marks a rider offline after 60 seconds without a location ping, and calls transit delayed when elapsed time exceeds the straight-line ETA by a 5-minute grace period.
  - Added admin-only `GET /api/admin/delays`, which returns active delayed orders and counts by reason.
  - Rate limiting applies to `/api/support/ask`; existing limits remain scoped to login and register. Admin delay reads are not rate limited.
  - Updated OpenAPI response contracts. Existing `.env.example` already documents the three LLM settings.
- **Model selection:** The configured provider is Google Gemini; `LLM_MODEL=gemini-3.5-flash-lite` was selected because it is a Flash-Lite model and the configured endpoint accepted it.
- **Tests:** 19 focused support tests cover all eight reason codes; read-only tool calling; retry after timeout, HTTP 429, and HTTP 503; wrong-status replacement; missing-key and failure fallbacks; customer ownership; prompt override; and admin-only delay listing. Model HTTP calls in the automated suite are mocked.
- **Validation:** Follow-up support suite passed 19/19 tests; full suite passed 168/168 across 8 suites in 165.82 s. The updated live Gemini support flow returned a valid answer using two model requests with synthetic order facts. The old 7-second total deadline had timed out; the new 12-second per-attempt timeout completed successfully. `node -c` checks and `git diff --check` passed.
- **How to test:** `npm.cmd test -- --runInBand tests/support.test.js`; full suite: `npm.cmd run test:run`.
- **Human review:** Pending — Aryan should review the delay classification rules and verify the configured model endpoint before enabling it.

---

### Bonus (P10)
- **Status:** ⚠️ Implemented and tests pass; required live rate-limit, surge, and batching checks remain pending.
- **Done:**
  - Kept rate limiting scoped to login, register, and support/ask. Login allows 30 failed requests per IP per 15 minutes and skips successful logins; register allows 300 requests per IP per 15 minutes; support allows 60 requests per authenticated user per 15 minutes. All limiter responses use the standard error envelope and include `Retry-After`; tests confirm order creation/status, rider location/offers/accept, payment webhook, and tracking are not throttled.
  - Added live surge calculation from READY unassigned orders and currently online riders with available capacity. Dispatch expands the default radius through 5/8/12 km as demand rises, and routes offer attempts through the oldest dispatchable orders first.
  - Added `GET /api/admin/bonus-status` for admins, reporting enabled bonuses and live surge metrics. Tracking SSE snapshots include `surge_level`.
  - Added capacity-safe two-order batching. The second assignment must be within 1 km pickup distance and within 45 degrees of the first order's delivery direction; incompatible offers are rejected, and rider capacity remains enforced.
  - Added migration `003_dispatch_surge.sql` for the READY/unassigned FIFO index; updated OpenAPI and README judge-facing live checks.
- **Tests:** Covers 429 headers/error shape and unmetered endpoints, oldest-first dispatch, expanded radius and surge metrics, admin-only status, tracking snapshot surge level, valid batching, pickup/direction rejection, and accept-time validation.
- **Validation:** Full suite passed **186/186** tests in each of three consecutive runs (9 suites each). Both dispatch race tests passed in all three runs. OpenAPI YAML parse, changed-JavaScript syntax checks, and `git diff --check` passed.
- **How a judge can see it live:** Use an admin token with `GET /api/admin/bonus-status`; leave more READY orders than available online riders to observe a higher surge level/radius; open an order tracking stream and inspect the initial `snapshot.surge_level`; run capacity-2 dispatch with nearby, same-direction orders to observe a second rider assignment; send **31 wrong-password login attempts from one IP within 15 minutes** to trigger 429 (successful logins do not count).
- **Rate-limit follow-up:** Updated limits for automated-judge traffic and verified the exact failed-login threshold, high register threshold, support per-user threshold, and same-IP user isolation. Targeted auth/support tests passed 41/41; the final full suite passed 188/188 across 9 suites. See the 2026-12-23 follow-up in `docs/AI_LOG.md`.

---

### Tests & Simulator (P11)
- **Status:** ✅ Implemented and full-scale validated
- **Done:**
  - Added `scripts/simulate.js` and `npm run simulate`. Defaults are 100 riders, 300 orders over two minutes, rider capacity 2, and 10% first-offer ignores to exercise offer expiry and re-dispatch.
  - Added configurable order pacing/concurrency, rider offer polling (5 s default), location updates, request timeouts, drain duration, and ignore rate.
  - Simulator creates actors and orders through the API, signs payment webhooks, advances restaurant/order states, accepts and delivers offers, and reports assignment/capacity observations and error counts without database access.
  - Added a README with local and live-link usage, pacing controls, and a warning that seeded actors/orders persist.
  - Batched eval actor inserts so setup avoids hundreds of sequential database round trips.
  - Changed BullMQ job IDs to hyphen delimiters because BullMQ rejects colons in custom job IDs.
  - Ensured intentionally ignored offer IDs stay ignored until expiry, so later re-dispatches can be accepted.
  - Fixed the dispatch queue storm found under load: stable order/round IDs deduplicate jobs and the later backlog redesign bounds queue admission by fresh rider count; no-rider jobs leave orders pending for the sweeper.
- **Earlier failed runs:** The live failures and their reported cause are summarized in the Live validation entry below. The simulator counts HTTP errors and incomplete deliveries as failures.
- **Successful full-scale run:** User confirmed the configured remote Redis is dedicated to testing. Using a fresh isolated test database schema, ran 100 riders and 300 orders over 2 minutes, then allowed a 180-second drain. Created/fetched 300; assigned/delivered 300; 0 undelivered; 0 double assignments; 0 capacity violations; 30 intentionally ignored offers; no API errors; average assignment 18.77 s and p95 54.97 s.
- **Database verification:** Found 300 `DELIVERED` orders and 30 `EXPIRED` offers, confirming intentionally ignored offers expired and were re-dispatched.
- **Validation:** Full suite passed 170/170 tests across 9 suites in 157.958 s. Both dispatch race tests then passed in three total repetitions: 50-accept runs logged 3.722 s, 3.779 s, and 3.642 s; all three 20-order/capacity-2 runs passed. Simulator/eval and dispatch targeted suites passed earlier; simulator help and JavaScript syntax checks passed. The simulator exits unsuccessfully on API errors, incomplete creation/readback/delivery, double assignments, or capacity violations.
- **Live simulator diagnostics follow-up:** Added per-step success/failure counts for order creation, rider locations, payment webhooks, restaurant accept/ready, offer polling/acceptance, pickup, and delivery. A 2xx response with an invalid business result is now a failure, makes the run exit nonzero, and prints the first failing response body with known secrets redacted; covered by a mock-server regression test.
- **Deployment checks:** The live `/health` endpoint returned 200, and `/api/admin/bonus-status` returned 401 without authentication. `render.yaml` configures the service to use its Key Value connection string and declares `noeviction`, but the actual live secret, Redis policy, and server logs cannot be verified from this repository. Local configuration uses a remote database/Redis; no local database or Redis is listening, and production startup rebuilds the shared dispatch set before starting the worker, so a production-mode server/simulator run was not attempted to avoid modifying shared state. Code inspection confirms the normal production startup starts the BullMQ worker; the Render-configured 5 km base radius covers the seeded rider/order coordinates, and the simulator refreshes rider locations every 5 seconds against the 60-second freshness window.
- **Live validation:** Early live runs assigned 5/300 orders, then 101/300; the latter run had 24 HTTP 500 errors on rider-location posts. The owner reported that live `REDIS_URL` pointed to an Upstash free database whose monthly request quota was exhausted. After switching `REDIS_URL` to Render Key Value, live runs passed:
  - 40 orders: 40/40 delivered; average assignment 6.52 s; p95 32.23 s; 0 errors.
  - 300 orders, 100 riders, 2 minutes: 300/300 delivered; 0 double assignments; 0 capacity violations; average assignment 6.93 s; p95 34.77 s; 30 deliberately ignored offers were re-dispatched; 0 errors.
  - **Lesson:** BullMQ polls Redis constantly. A pay-per-command free Redis tier is unsuitable for production dispatch; use a fixed-price instance.

### Contract hardening
- **Status:** ✅ Done (2026-12-23)
- **Done:**
  - Normalized order creation aliases: `restaurant_id`/`restaurantId`, item `price`/`unit_price` and `quantity`/`qty`, and drop `{lat,lng}`/`{latitude,longitude}`/top-level `drop_lat`/`drop_lng`.
  - Canonicalized idempotency request bodies before hashing so unknown fields are ignored and supported aliases follow the same create-order contract.
  - Added lowercase status normalization and `latitude`/`longitude` rider-location aliases.
  - Added malformed-JSON detection in the central error middleware, returning `400` with the standard error envelope instead of `500`.
  - Expanded OpenAPI order and location request schemas and accept response/error documentation.
- **Tests:** Added order alias/total/malformed-JSON tests and rider alias/expired-offer/other-rider accept tests.
- **Validation:** Final full suite passed 178/178 tests across 9 suites in 270.391 s. Targeted order suite passed 49/49 and rider suite passed 28/28.

### Dispatch backlog redesign and eval reset
- **Status:** ✅ Implemented; full suite/race rerun blocked by the test Redis request quota.
- **What changed:**
  - The 5-second sweeper checks the 60-second fresh-rider count first and does nothing when it is zero, even with 500 pending orders.
  - With fresh riders, it selects eligible orders by `created_at, id` and enqueues at most two per fresh rider per tick. NO_RIDER and expired-offer work stays pending for the sweeper; workers do not enqueue retries. Dispatch job completion/failure retention is capped at 100.
  - `GET /api/admin/dispatch-debug` now reports safe Redis used-memory metrics.
  - Added admin-only `POST /api/admin/reset`, guarded by `ENABLE_EVAL=true` and exact body `{"confirm":"RESET"}`. It pauses dispatch, waits for active jobs, removes eval data transactionally, preserves admins, clears the queue and rider/dispatch Redis keys, then resumes dispatch.
  - Updated OpenAPI for the memory metrics and reset endpoint.
- **Tests:** Added focused tests for the 500-pending/no-fresh-riders case, oldest-first capped scheduling, worker retry behavior, admin/confirmation enforcement, and reset clearing orders/offers/events/idempotency/webhooks/riders/non-admin users while preserving admins.
- **Validation:** Focused sweeper, worker, admin-debug, and isolated-reset tests passed 9/9 against the safety-checked test database; JavaScript syntax checks, OpenAPI YAML parsing, and `git diff --check` passed. An initial standalone reset test emitted a `TLSWRAP` open-handle diagnostic from the remote test DB connection; the grouped rerun completed without that diagnostic.
- **Validation limitation:** Did not run the full suite or three dispatch-race repetitions because the configured Upstash test Redis had already returned `max requests limit exceeded`; no additional test traffic was sent to it.
- **What broke:** The prior sweeper enqueued every pending order on every tick, while NO_RIDER jobs also re-enqueued themselves. That caused pending-order backlogs to grow even when there were no fresh riders. The new flow only feeds work when riders are fresh and never self-retries a no-rider job.

### Dispatch throughput and performance instrumentation
- **Status:** ✅ Done (2026-12-23)
- **What changed:**
  - Rider offer polling now reads each rider's expiring Redis sorted set, returning only `{offer_id, order_id}` without a PostgreSQL query on the normal poll path. PostgreSQL transactions remain authoritative for acceptance; cache entries are removed on accept, decline, expiry, and cancellation.
  - Dispatch scheduling is event-driven after READY commits, offer expiry/decline, rider capacity release, and rider comeback. The 5-second sweeper remains a safety net. The scheduler checks fresh riders first, reconciles its queued-job index, then queues oldest eligible orders up to two jobs per fresh rider with stable round-based job IDs.
  - Location GEO and last-seen writes are atomic in Redis; nearby-rider freshness is fetched in one batched `ZMSCORE`.
  - Added bounded rolling metrics for event-loop delay, dispatch job duration, offers/location request latency, and PostgreSQL pool wait. `GET /api/admin/dispatch-debug` reports those summaries, pool/worker capacity, scheduled dispatch jobs, queue/rider state, and Redis memory/capabilities.
  - Production request logging stays light; the SSE stream remains uncompressed. The simulator prints READY-to-offer, offer-to-accept, and accept-to-delivery timings; offer creation is estimated by the first poll that observes it.
  - PostgreSQL pool max and dispatch worker concurrency are both 10. Offer/status query paths were consolidated where transaction and safety invariants allow.
- **Tests:** Added Redis-cache/no-Postgres poll coverage, cache expiry/removal checks, bounded event scheduler and oldest-first coverage, atomic location/freshness checks, DB round-trip checks for offer creation and READY, metrics summary tests, and simulator phase timing coverage. Existing dispatch race tests remain part of the full suite.
- **Validation:** Full suite passed 210/210 tests across 18 suites. After adding the explicit cancellation-cache cleanup case, `tests/riders.test.js` passed 31/31; syntax checks, OpenAPI YAML parsing, and `git diff --check` passed.

### Phase 11 — README and judge guide
- **Status:** ✅ Done (2026-12-23)
- **Done:** Rewrote `README.md` with the live API/docs links, system summary and Mermaid diagram, local setup, environment variable names only, the full endpoint list, request assumptions, SSE channels/events, dispatch safety and timeout behavior, location scaling, bounded queue design, tests/simulator instructions, live bonus checks, free-hosting limits, and the user-provided live simulator result.
- **Validation:** Cross-checked documented API routes against OpenAPI and source route declarations. Cross-checked environment variable names against `.env.example`, the environment schema, and direct runtime references. No tests were run because this was documentation-only.
- **Human checked:** Pending owner review. The live simulator metrics are the values provided by the user; they were not independently rerun.

### Final verification and human checks (2026-12-26)
- Removed `dispatch_out.txt` and `tests/dispatch_result.txt` after checking for references. No source or test code references them; the only remaining match for `dispatch_out.txt` is historical documentation, plus the ignore rule.
- An earlier full-suite run failed (151/211 tests) after the configured Redis service exceeded its request quota. The latest run after the approved fixes passed: 18/18 suites and 223/223 tests in 247.368 s.
- After fixes 1–2, the full suite passed 214/214 tests across 18 suites. Focused UUID route tests passed 91/91 across 3 suites; focused auth tests passed 26/26.
- The implemented AI support timeout in `src/modules/support/model.js` is an 18-second total deadline; the per-attempt timeout is 12 seconds.
- Live smoke checks run after the initial cleanup: `/health` returned `{"status":"ok"}`; `/docs/` served Swagger UI; the tracking page loaded. The one-order simulator run created one rider, restaurant, customer, and order; its signed test payment webhook succeeded and the order reached DELIVERED with no dispatch/capacity errors. This used the test webhook, not a real payment-provider charge.
- Live `POST /api/support/ask` returned HTTP 200 with a fallback-style answer; a model-generated provider response was not confirmed. The authenticated tracking stream returned HTTP 200 and a snapshot.
- The live simulator does not clean up: those three test actors and the delivered test order remain in the live database. No cleanup/reset was run.
- Tracking-page UI follow-up: the Connect form displayed the PLACED snapshot and then the CANCELLED status event; the stream was disconnected. One additional eval actor set and order were created, and the order was cancelled after the check.
- AI-support follow-up: a fresh live support request returned a non-fallback answer consistent with `PLACED` / `PAYMENT_PENDING`; its unpaid test order was cancelled. This created a third eval actor set and a second cancelled test order, all still present in the live database.
- The user subsequently confirmed that all seven previously pending human checks passed. The automated test run remains recorded separately from that confirmation.
