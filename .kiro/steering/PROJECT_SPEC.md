# PROJECT SPEC: Tomato Live (shared memory for Kiro and ChatGPT)

This file is the single source of truth. Read it before every task. If anything conflicts with it, stop and ask.

## 1. Context
- Contest: INDIA AI OPEN 2026 (AccioJob), Round 2, Backend, Build. Solo.
- Deadline: 26 Dec 2026, 11:59 PM IST. Submit: public GitHub repo, live link, 3 lines on what was built.
- Any AI tool is allowed. The walkthrough asks where AI was used and checked, code structure, and what broke.
- Commit history is read. Commit after every working step.
- Owner: Aryan. Knows the Node/Express names but is not confident coding. Explain in simple English.

## 2. Problem (from the brief)
Tomato does 50,000 orders a day in one city. When food is ready, the nearest free rider must be assigned within seconds.
No order may go to two riders, no rider may take more than capacity, customers see the rider move live with an ETA.
Backend only; the API is what is tested.

Architecture expected: Order API, async dispatch worker driven by a queue (NEVER inside the HTTP request),
rider location ingestion (ping every 5 s), realtime gateway (SSE or WebSocket). One deployable with clear modules.

## 3. Required contract (keep paths EXACTLY)
- POST /api/orders (header Idempotency-Key)
- POST /api/orders/:id/status
- POST /api/riders/:id/location
- POST /api/riders/:id/offers/:offerId/accept
- GET  /api/orders/:id
- GET  /api/orders/:id/track   (SSE)
- OpenAPI docs at /docs

### Test hooks (automated tests use these, keep EXACTLY)
- POST /api/eval/actors  body {"riders":n,"restaurants":n,"customers":n,"near":{"lat":..,"lng":..},"rider_capacity":2}
  returns {"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}
  Enabled by env flag ENABLE_EVAL=true. No login needed.
- GET /api/riders/:id/offers returns {"offers":[{"offer_id","order_id"}]}
- POST /api/payments/webhook  body {"id","type":"payment.succeeded","data":{"order_id","amount"}}
  header X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
  secret on deployment: whsec_aiopen_r2_test
- Order JSON includes id, status, total (at the top level, not wrapped).

## 4. Requirements
- M1 Roles customer, restaurant, rider, admin (JWT), input validation, one consistent error format.
- M2 State machine PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED with cancellation rules. Idempotent order creation.
- M3 Efficient location storage (Redis GEO). Rider silent 60 s = offline.
- M4 On READY, offer to nearest available rider in radius. 30 s to accept, else next rider. Safe in parallel.
- M5 Customer subscribes to own order: status, rider location, updating ETA.
- M6 Signed mock payment webhook: verify, idempotent, restaurant can accept only after payment success.
- M7 POST /api/support/ask answers "where is my order?" and "why is it late?" from real data through tool calls. Never invent status. Classify delay reasons for ops.
- G1 Integration tests for dispatch races.  G2 Simulator: 200 orders, 100 moving riders.
- Bonus (+30, must work live): rate limiting, surge-aware assignment, batching 2 orders to one rider.

### Scoring
API/auth/docs 10, state machine and idempotency 15, location store 10, dispatch concurrency 20
(their simulator: 100 riders, 300 orders in 2 minutes, zero double assignment), realtime and ETA 15,
webhook (forged and replayed rejected) 10, AI support 10, engineering 10, bonus +30.

## 5. Tech decisions
Node.js LTS, JavaScript (no TypeScript), Express, PostgreSQL (Neon) with `pg` and plain SQL (no ORM),
Redis-compatible store (Render Key Value) with ioredis, BullMQ, SSE, zod, jsonwebtoken, bcrypt,
swagger-ui-express, Jest + supertest.
Why Postgres: transactions, row locks and unique indexes give the "no double assignment" guarantee.

Folders: src/modules/{auth,orders,riders,dispatch,tracking,payments,support,eval,admin},
src/{config,db,redis,queue,middleware}, src/app.js, src/server.js, migrations/, tests/, scripts/, docs/.

## 6. Design rules (do not weaken)

### Data
users, riders(capacity, active_count with CHECK 0<=active_count<=capacity), orders(status, total, rider_id,
payment_status, pickup and drop lat/lng, timestamps), order_events, offers(order_id, rider_id,
status PENDING|ACCEPTED|EXPIRED|REJECTED, expires_at), idempotency_keys UNIQUE(customer_id,key),
webhook_events(event_id PRIMARY KEY).
Partial unique indexes on offers(order_id): one WHERE status='PENDING', one WHERE status='ACCEPTED'.

### State machine and permissions
- PLACED->ACCEPTED: owning restaurant, only if payment_status='PAID'
- ACCEPTED->READY: owning restaurant (then enqueue dispatch AFTER commit)
- READY->PICKED_UP: assigned rider only
- PICKED_UP->DELIVERED: assigned rider only
- CANCELLED: customer or restaurant from PLACED/ACCEPTED; admin from PLACED/ACCEPTED/READY; never after PICKED_UP
- Anything else: 409. Change status inside a transaction with SELECT ... FOR UPDATE.
- DELIVERED or CANCELLED releases rider capacity exactly once and expires pending offers.
- Assumed request body: {"status":"READY"}

### Idempotency
Header required. In ONE transaction: INSERT key ON CONFLICT DO NOTHING. New key: create order, save response.
Existing key with same body hash: return the saved response. Different body: 422.

### Dispatch (the most important part)
- Candidates: Redis GEOSEARCH from restaurant, radius DISPATCH_RADIUS_KM (default 5), nearest first.
  Only riders seen in the last 60 s who have not already been offered this order in the current round.
- Create offer in one transaction: lock ORDER row, check READY, no rider, no live offer; then lock RIDER row
  FOR UPDATE SKIP LOCKED; require active_count + live pending offers < capacity; insert offer (expires in 30 s).
- Accept in one transaction, same lock order (order, then rider, then offer):
  offer is PENDING, belongs to this rider, expires_at > now();
  order is READY with rider_id NULL; rider active_count < capacity. Then set all together. Any failure: rollback, 409.
- Late accept returns 409 OFFER_EXPIRED. Same rider repeating a successful accept returns 200.
- Delayed BullMQ job at 30 s expires the offer (only if still PENDING) and dispatches to the next rider.
- No rider found: retry in a few seconds. All candidates tried: start a new round.
- Safety net: keep a Redis set of orders waiting for dispatch; a sweeper every 5 s re-queues stuck ones.
  Rebuild that set from Postgres once at startup (the free Redis store is in memory only).

### Locations
POST location writes only to Redis: GEOADD riders:geo (longitude first) and ZADD riders:lastseen.
No Postgres write per ping. A sweeper removes riders silent for 60 s. A rider can post only its own location.

### Tracking and ETA
SSE. Auth by Authorization header or ?token=. Only the order's customer, restaurant, assigned rider or admin.
Send a snapshot on connect, then events status, rider_location, eta; heartbeat every 15 s.
Fan out with Redis pub/sub. Clean up on disconnect.
ETA = straight line distance x 1.3 at 20 km/h. Before pickup: rider->restaurant->customer plus remaining prep
time. After pickup: rider->customer.

### Webhook
Use the RAW request body for this route (before express.json). Parse t and v1, compare with
crypto.timingSafeEqual, reject timestamps older or newer than 300 s. Bad or missing signature: 401.
Insert event_id in the same transaction as the payment update; a repeated id changes nothing and
returns 200 {"received":true,"duplicate":true}. amount must equal order total, else 422.

### AI support
POST /api/support/ask {"order_id","question"}; a customer can ask only about own order.
The model gets read-only tools (get_order, get_order_timeline, get_rider_location, classify_delay).
The server, not the model, enforces ownership. Response includes status taken from the database.
If the reply names a different status, or the model call fails or times out, return a template answer built from data.
Delay reasons are computed by code: PAYMENT_PENDING, RESTAURANT_NOT_ACCEPTED, KITCHEN_DELAY,
NO_RIDER_AVAILABLE, OFFERS_TIMING_OUT, RIDER_OFFLINE, IN_TRANSIT_DELAY, ON_TIME. Ops list: GET /api/admin/delays.
Env: LLM_API_KEY, LLM_BASE_URL, LLM_MODEL (OpenAI-compatible endpoint).

### Errors and security
Every error: {"error":{"code":"...","message":"...","details":[]}}. Codes: 400, 401, 403, 404, 409, 422, 429, 500.
No stack traces to clients. No secrets in git (.env ignored, .env.example committed).
Registration can never create an admin; admin is seeded from env.
Eval tokens last long enough for the whole contest test window (7 days or more).
Rate limit ONLY login, register and support/ask, so the contest load test is never blocked.

### Free hosting rules
/health must not query Postgres. Background sweepers must not query Postgres when there is nothing to do
(so Neon can sleep and stay inside its free compute). Keep the pg pool small (about 10).
Redis eviction policy: noeviction.

## 7. Assumptions to write in the README
The brief does not give the create-order body, status body or location body. Use:
order {"restaurant_id","items":[{"name","price","quantity"}],"drop":{"lat","lng"}} (also accept restaurantId;
if drop is missing use the customer's saved location; total = sum of items), status {"status"},
location {"lat","lng"}. Be lenient about extra fields. Money is one consistent number unit everywhere.
IF AccioJob publishes sample bodies or tests, those override this section.

## 8. Working rules
1. One phase at a time. Do not start the next until the current one runs and its checks pass.
2. After each phase update docs/PROGRESS.md (done, pending, decisions) and docs/AI_LOG.md
   (what AI wrote, what the human checked and how, what broke, how it was fixed). Never invent a check.
3. Commit with a clear message and push after each phase.
4. Never delete or weaken a test to make it pass.
5. End every phase with: what you built, how to test it, and 5 lines explaining it simply.