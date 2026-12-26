# Tomato Live 

**Live API:** [https://tomato-live-api-3jfm.onrender.com](https://tomato-live-api-3jfm.onrender.com)<br>
**Interactive API documentation:** [https://tomato-live-api-3jfm.onrender.com/docs](https://tomato-live-api-3jfm.onrender.com/docs)<br>
**Tracking demo:** [https://tomato-live-api-3jfm.onrender.com/track.html](https://tomato-live-api-3jfm.onrender.com/track.html)

Tomato Live is a Node.js and Express backend for food orders and delivery dispatch. It stores orders in PostgreSQL and uses transactions, row locks, and unique indexes to protect assignment and rider capacity; Redis stores rider locations, short-lived offer views, queue state, and tracking messages. A BullMQ worker assigns ready orders outside the HTTP request, while customers follow status, rider location, and ETA over Server-Sent Events (SSE). The API also supports signed payment webhooks, AI-assisted order support, rate limiting, surge-aware dispatch, and compatible two-order batching.

## Architecture

```mermaid
flowchart LR
  Actors["Customers, restaurants, riders, admins"] --> API["Express API<br/>authentication, validation, REST"]
  API <--> DB[("PostgreSQL<br/>orders, users, events")]
  API <--> Redis[("Redis-compatible store<br/>GEO, offer cache, BullMQ, Pub/Sub")]
  Redis --> Queue["BullMQ dispatch queue"]
  Queue --> Worker["Dispatch worker"]
  Worker <--> DB
  Worker <--> Redis
  API --> SSE["SSE tracking endpoint"]
  Redis --> SSE
  API --> Support["Support tools / configured LLM"]
```

Dispatch jobs run in a worker, not inside the order-status HTTP request. The API commits a READY transition first, then signals dispatch. Redis Pub/Sub carries tracking updates to the SSE stream.

For the detailed component and sequence diagrams, database constraints, Redis key inventory, dispatch locks, queue bounds, and design trade-offs, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Live endpoints

The complete request and response schemas are in the [live OpenAPI UI](https://tomato-live-api-3jfm.onrender.com/docs) and [OpenAPI file](docs/openapi.yaml). Unless marked public or otherwise noted, API routes require a JWT bearer token.

| Method | Path | Purpose / access |
|---|---|---|
| `GET` | `/health` | Public health check; does not query PostgreSQL |
| `GET` | `/docs/` | Public Swagger UI |
| `GET` | `/track.html` | Public browser tracking demo |
| `POST` | `/api/auth/register` | Register a customer, restaurant, or rider |
| `POST` | `/api/auth/login` | Login and receive a JWT |
| `POST` | `/api/orders` | Customer creates an idempotent order; requires `Idempotency-Key` |
| `GET` | `/api/orders/:id` | Read an order if permitted |
| `POST` | `/api/orders/:id/status` | Advance/cancel an order under the state-machine rules |
| `GET` | `/api/orders/:id/track` | Authorized order tracking stream (SSE) |
| `POST` | `/api/riders/:id/location` | Rider updates their own location |
| `GET` | `/api/riders/:id/offers` | Rider reads their current offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Rider accepts an offer |
| `POST` | `/api/riders/:id/offers/:offerId/decline` | Rider declines an offer |
| `POST` | `/api/payments/webhook` | Verify and process a signed payment event |
| `POST` | `/api/support/ask` | Authenticated customer asks about their own order |
| `GET` | `/api/admin/delays` | Admin reads delay classifications |
| `GET` | `/api/admin/bonus-status` | Admin reads enabled bonuses and current surge level |
| `GET` | `/api/admin/dispatch-debug` | Admin reads queue, rider, Redis, and performance diagnostics |
| `POST` | `/api/admin/reset` | Admin-only eval reset; available only when `ENABLE_EVAL` is enabled |
| `POST` | `/api/eval/actors` | Seed test actors; no login, but only when `ENABLE_EVAL` is enabled |

Rate limiting is deliberately limited to login, registration, and support/ask. Order, status, location, offer, accept, webhook, and tracking routes are not rate limited.

## Request-body assumptions

The brief does not define every request body. These are the implemented assumptions; unknown extra fields are ignored where the schemas allow them.

- **Create order** (`POST /api/orders`): send `{"restaurant_id":"<restaurant-uuid>","items":[{"name":"Meal","price":12.5,"quantity":2}],"drop":{"lat":12.97,"lng":77.59}}`. `restaurantId` is also accepted. Items accept `unit_price` for `price` and `qty` for `quantity`. Drop coordinates accept `{lat,lng}`, `{latitude,longitude}`, top-level `latitude`/`longitude`, or `drop_lat`/`drop_lng`. If drop coordinates are omitted, the customer's saved location is used. The total is the sum of each item's `price * quantity`; use one consistent money unit throughout.
- **Change status** (`POST /api/orders/:id/status`): send `{"status":"READY"}`. Lowercase status names are accepted too. The authenticated role and state machine still determine whether the transition is allowed.
- **Update location** (`POST /api/riders/:id/location`): send `{"lat":12.97,"lng":77.59}`; `latitude`/`longitude` are aliases. Coordinates are decimal degrees, and a rider can update only their own location.
- **Payment webhook**: send `{"id":"<event-id>","type":"payment.succeeded","data":{"order_id":"<order-id>","amount":25}}` with `X-Signature: t=<unix-seconds>,v1=<hex-hmac>`. The HMAC-SHA256 is calculated over `<timestamp>.<raw-request-body>` using the deployment's configured webhook secret. Replays are idempotent.
- **Support** (`POST /api/support/ask`): send `{"order_id":"<order-id>","question":"Where is my order?"}`. The customer must own the order.
- **Eval actor setup** (`POST /api/eval/actors`): send `{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}`. This test hook is disabled unless `ENABLE_EVAL` is enabled.

Errors use the same envelope: `{"error":{"code":"...","message":"...","details":[]}}`.

## Test logins

There are two ways to get judge accounts. Both are intended for an eval/test deployment; `/api/eval/actors` is available only when `ENABLE_EVAL=true`.

### Seed actors and receive role tokens

`POST /api/eval/actors` requires no login. Example:

```http
POST /api/eval/actors
Content-Type: application/json

{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}
```

Response shape (IDs and tokens are generated for each call):

```json
{
  "riders": [{"id": "<rider-id>", "token": "<rider-jwt>", "capacity": 2}],
  "restaurants": [{"id": "<restaurant-id>", "token": "<restaurant-jwt>"}],
  "customers": [{"id": "<customer-id>", "token": "<customer-jwt>"}]
}
```

Use the returned token as `Authorization: Bearer <token>` for requests made by that role. The endpoint creates new actors; it does not return their generated passwords.

### Register and log in with chosen credentials

Register one account for each role with `POST /api/auth/register`. Pick a password of at least eight characters and reuse the same credentials for login:

```json
{"email":"judge-customer@example.test","password":"JudgePass123!","role":"customer","name":"Judge Customer","lat":12.97,"lng":77.59}
```

```json
{"email":"judge-restaurant@example.test","password":"JudgePass123!","role":"restaurant","name":"Judge Restaurant","lat":12.97,"lng":77.59}
```

```json
{"email":"judge-rider@example.test","password":"JudgePass123!","role":"rider","name":"Judge Rider","capacity":2}
```

Successful registration returns HTTP 201 and the same basic shape as login:

```json
{"token":"<jwt>","user":{"id":"<user-id>","email":"judge-customer@example.test","role":"customer","name":"Judge Customer"}}
```

To log in, send the registered email and password to `POST /api/auth/login`:

```json
{"email":"judge-customer@example.test","password":"JudgePass123!"}
```

Login returns HTTP 200 with `{"token":"<jwt>","user":{"id":"<user-id>","email":"<email>","role":"<role>","name":"<name>"}}`. Repeat with the restaurant or rider credentials to get a token for that role. The admin account is seeded from `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the deployment's environment; the admin password is not published here.

## Tracking over SSE

Connect to `GET /api/orders/:id/track` with a bearer token. The customer's order, owning restaurant, assigned rider, or an admin may subscribe. Events are UTF-8 `text/event-stream` records separated by a blank line:

```text
event: snapshot
data: {"order_id":"<order-id>","status":"READY","rider_id":null,"pickup":{"lat":12.97,"lng":77.59},"drop":{"lat":12.98,"lng":77.60},"rider_location":null,"eta":null,"surge_level":0}

event: status
data: {"order_id":"<order-id>","status":"PICKED_UP","rider_id":"<rider-id>","updated_at":"<timestamp>"}

event: rider_location
data: {"order_id":"<order-id>","rider_id":"<rider-id>","lat":12.97,"lng":77.59,"updated_at":"<timestamp>"}

event: eta
data: {"order_id":"<order-id>","eta":{"minutes":7,"distance_km":2.1,"prep_remaining_minutes":0,"calculated_at":"<timestamp>"}}
```

The `snapshot` is sent first; `status`, `rider_location`, and `eta` follow as data changes. `eta` can be `null` when no rider has been assigned or there is not enough location data. A comment heartbeat is sent every 15 seconds:

```text
: heartbeat
```

Internally, order updates use Redis Pub/Sub channel `tracking:order:<order-id>` and rider pings use `tracking:rider:<rider-id>`. The example above shows the event shape; the IDs, coordinates, and timestamps are placeholders.

## How double assignment is prevented

Offer creation and acceptance use PostgreSQL transactions and a consistent lock order: **order, then rider, then offer**. On acceptance, the transaction locks the order and rider, checks that the offer is still pending and belongs to that rider, verifies the rider has capacity, then assigns the rider, updates capacity, changes the offer state, and records the event together. Partial unique indexes additionally enforce at most one pending and one accepted offer per order, and a rider-table check prevents `active_count` from exceeding capacity. If two accept requests race, one transaction wins; the other sees the updated state and cannot assign the order again.

## What happens when a rider accepts after the timeout

Offers expire after 30 seconds. The accept transaction checks both the offer's pending state and its expiry time while holding the relevant locks. A late accept returns `409` with `OFFER_EXPIRED` and does not change the order assignment or rider capacity. The delayed BullMQ job expires an offer only if it is still pending; if a valid accept won the race, the expiry job leaves it alone and dispatch proceeds normally.

## How location writes scale

**Now:** one Redis-compatible store holds the GEO location index and last-seen sorted set. Each location ping updates both atomically with Redis Lua; the sorted-set updates are O(log N), and there is no SQL query or PostgreSQL write per ping. A Redis Pub/Sub message carries the live location to interested tracking streams.

**Next:** shard location data by city or geohash, use Redis Cluster as volume grows, and batch/archive location history separately rather than writing every ping to the transactional order database.

## Bounded dispatch queue

The scheduler checks for fresh riders before looking up pending orders. With zero fresh riders it queues no per-order retry jobs. When riders are available, it selects the oldest eligible orders first and admits at most **two dispatch jobs per fresh rider** at a time. Stable order-and-round job IDs deduplicate work; the queue index is reconciled with active/waiting jobs. A no-rider job exits and leaves its order pending for the 5-second safety sweeper, while READY, expiry/decline, rider-capacity-release, and rider-comeback events wake dispatch immediately. Completed and failed jobs have bounded retention.

This bounds queue growth when many orders wait without riders, prevents older work from being repeatedly buried by retries, and limits Redis memory use. Admins can inspect queue counts, scheduled jobs, fresh riders, pending orders, Redis memory, and runtime timing summaries with `GET /api/admin/dispatch-debug`.

## Bonus features: live judge checks

- **Rate limiting:** Only login, registration, and support/ask are limited. Login counts failed attempts only: send **31 wrong-password login attempts from one IP within 15 minutes** to trigger `429`; successful logins do not count. Registration allows 300 requests per IP per 15 minutes, and support allows 60 per authenticated user per 15 minutes. A `429` includes `Retry-After` and the standard error format.
- **Surge-aware assignment:** With an admin token, call `GET /api/admin/bonus-status` and inspect `features`, top-level `surge_level`, and the nested `surge` object (`waiting_orders`, `free_riders`, and `radius_km`). Create more READY orders than there are free online riders to observe the radius expand; with the default base radius the levels use 5, 8, and 12 km. The tracking `snapshot` also includes `surge_level`.
- **Batching:** Use rider capacity 2 and orders with pickup points within 1 km and drops in a similar direction (within 45 degrees). The rider can receive a second compatible order only while capacity remains available; incompatible orders are not batched.

## Feature status

| Feature | Status | Code location | How to see it live |
|---|---|---|---|
| M1 — Roles, JWT auth, validation, error envelope | Done | `src/modules/auth/`, `src/middleware/authenticate.js`, `src/middleware/errorHandler.js` | Register or log in as customer, restaurant, or rider; try an invalid request in `/docs` and inspect the standard error envelope. |
| M2 — Order lifecycle and idempotent creation | Done | `src/modules/orders/`, `migrations/001_initial_schema.sql` | Create an order with an `Idempotency-Key`, retry the same request, then advance it through the documented role/state transitions. |
| M3 — Redis rider locations and 60-second freshness | Done | `src/modules/riders/location.js`, `src/modules/riders/routes.js` | Post a rider location, then check `online_riders` in admin dispatch diagnostics or observe rider eligibility during dispatch. |
| M4 — Safe dispatch, offers, timeout and acceptance | Done | `src/modules/dispatch/`, `src/queue/index.js`, `src/modules/riders/` | Mark a paid order READY, poll offers as the rider, then accept; admin dispatch diagnostics show worker and queue state. |
| M5 — SSE tracking and ETA | Done | `src/modules/tracking/`, `public/track.html` | Open the tracking demo for an authorized order or connect to its SSE endpoint and watch snapshot/status/location/ETA events. |
| M6 — Signed, idempotent payment webhook | Done | `src/modules/payments/`, `scripts/pay.js` | Send a correctly signed `payment.succeeded` event in a deployment configured with its webhook secret; the order payment state and event timeline update. |
| M7 — Order support and delay classification | Done | `src/modules/support/`, `src/modules/admin/service.js`, `src/modules/admin/routes.js` | Ask about an owned order with `/api/support/ask`; use an admin token with `/api/admin/delays` to inspect delay classifications. |
| G1 — Dispatch race integration tests | Done | `tests/dispatch*.test.js`, `.github/workflows/test.yml` | Run `npm run test:run`; the test suite includes concurrent accept/capacity race cases. |
| G2 — API simulator | Implemented and full-scale validated | `scripts/simulate.js`, `tests/simulator.test.js` | Run the simulator against a dedicated eval-enabled deployment; it reports step failures, delivery, safety checks, and timings. |
| Bonus — Rate limiting | Done | `src/modules/auth/routes.js`, `src/modules/support/routes.js`, `src/middleware/rateLimitHandler.js` | Send 31 failed logins from one IP within 15 minutes to trigger 429; registration and authenticated support have their own limits. |
| Bonus — Surge-aware assignment | Done | `src/modules/dispatch/bonus.js`, `src/modules/dispatch/service.js`, `src/modules/admin/routes.js` | With an admin token, inspect `/api/admin/bonus-status`; create waiting READY orders to see the reported surge level/radius increase. |
| Bonus — Compatible two-order batching | Done | `src/modules/dispatch/bonus.js`, `src/modules/dispatch/service.js` | Seed a rider with capacity 2 and two orders with pickups within 1 km and similar drop direction; inspect assignment and ensure an incompatible order is not batched. |

## Local setup, tests, and simulator

Requirements: Node.js 20 or newer, PostgreSQL, and a Redis-compatible service.

1. Install packages: `npm install` (macOS/Linux) or `npm.cmd install` (Windows PowerShell).
2. Copy `.env.example` to `.env` in PowerShell with `Copy-Item .env.example .env`.
3. Configure the local PostgreSQL/Redis URLs and secrets in your local `.env`; do not commit or share that file. Keep test services isolated from production. The tests require a separate `TEST_DATABASE_URL`.
4. Start the server with `npm start` or `npm.cmd start` in Windows PowerShell. It runs database migrations before listening. To run migrations separately, use `npm run migrate` or `npm.cmd run migrate`.
5. Open `http://localhost:3000/docs` for the local API docs.

Run the complete Jest suite, including dispatch race tests:

```sh
npm run test:run
```

In Windows PowerShell, use:

```powershell
npm.cmd run test:run
```

Run the simulator against a local or dedicated eval-enabled deployment:

```sh
npm run simulate -- --base-url https://tomato-live-api-3jfm.onrender.com --riders 100 --orders 300 --minutes 2
```

In Windows PowerShell, use:

```powershell
npm.cmd run simulate -- --base-url https://tomato-live-api-3jfm.onrender.com --riders 100 --orders 300 --minutes 2
```

The simulator seeds actors and creates persistent test orders; it does not clean up after itself. Use a deployment and data set you are authorized to modify. The output includes step-level successes/failures, the first failing response body with known secrets redacted, assignment safety checks, and phase timings. READY-to-offer and offer-to-accept timings use the first poll that observes an offer as an approximation of its creation time.

### Environment variable names

Names only; configure values privately in `.env` or the deployment settings.

- **Application:** `NODE_ENV`, `PORT`, `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `DISPATCH_RADIUS_KM`, `ENABLE_EVAL`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`
- **Sweep intervals:** `SWEEPER_INTERVAL_MS`, `DISPATCH_SWEEPER_MS`
- **Tests:** `TEST_DATABASE_URL`
- **Simulator:** `BASE_URL`

## Reported live simulator run

The reported run used **300 orders**, **100 riders**, and **2 minutes** of order creation. It delivered **300/300** orders, with **0 double assignments**, **0 capacity violations**, an average assignment time of **6.93 seconds**, and a p95 assignment time of **34.77 seconds**. **30 offers were deliberately ignored** to exercise timeout and redispatch.

## AI usage

As recorded in [docs/AI_LOG.md](docs/AI_LOG.md), Kiro and GitHub Copilot wrote most of the implementation from the written project specification. The log records automated checks and failures/fixes throughout development; it does not establish that the owner reviewed every code change.

### Owner checks recorded

- The owner authorized a local API run using the configured remote test services and later confirmed that the remote Redis was dedicated to testing.
- The owner supplied the live simulator figures in this README. The AI log explicitly says those figures were copied as supplied and were not independently rerun.
- Code/diff review, live worker-log inspection, and several design/demo checks remain marked **pending** in the AI log. Those items are still pending; this section does not claim that they were completed.

### Bugs and operational issues recorded

- **Test database isolation:** The log records that, with `TEST_DATABASE_URL` empty, tests fell back to the production Neon `DATABASE_URL`. The test helper was changed to fail closed unless a separate test database URL is configured; the log does not report production data being altered.
- **Dispatch backlog:** Earlier simulator runs created duplicate retry work faster than workers could drain it. Stable order/round job IDs, no-rider jobs that exit instead of self-retrying, rider-aware queue bounds, and event-driven wakeups with a safety sweeper addressed the backlog.
- **BullMQ job IDs:** BullMQ rejected IDs containing colons. Dispatch and expiry job IDs were changed to use hyphens.
- **Live Redis quota:** The owner reported that the live app's Upstash free Redis request quota was exhausted. The owner switched `REDIS_URL` to Render Key Value, after which the owner reported successful live runs. This was an environment/provider change, not a code fix.

## Free-hosting limits

The free web instance sleeps after 15 minutes of inactivity and can take about one minute to wake. The first request after idle may therefore be slow or time out; allow for the wake-up before judging normal request or dispatch latency.

See [docs/PROGRESS.md](docs/PROGRESS.md) for phase status and [docs/AI_LOG.md](docs/AI_LOG.md) for the recorded implementation and validation history.
