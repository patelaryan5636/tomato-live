# Architecture

Tomato Live is an Express API backed by PostgreSQL for durable business state and a Redis-compatible Key Value service for dispatch coordination, rider presence, offer polling, and live tracking. BullMQ runs dispatch work outside HTTP requests. PostgreSQL transactions and constraints remain authoritative for order assignment and rider capacity.

## Component diagram

```mermaid
flowchart LR
  Actors["Customers, restaurants, riders, admins"] --> API["Express API<br/>authentication, validation, REST"]
  API --> Auth["Auth and role middleware"]
  API --> Orders["Orders and payment webhooks"]
  API --> Riders["Rider location and offers"]
  API --> Support["Support and delay reporting"]
  API --> Tracking["SSE tracking"]
  API --> Ops["Admin and eval operations"]

  Orders <--> PG[("PostgreSQL<br/>durable state and transactions")]
  Auth <--> PG
  Riders <--> PG
  Support <--> PG
  Ops <--> PG

  Riders <--> Redis[("Redis-compatible Key Value<br/>GEO, presence, offer cache")]
  Orders <--> Redis
  Tracking <--> Redis
  Ops <--> Redis

  Orders --> Scheduler["Event-driven scheduler<br/>plus 5-second safety net"]
  Riders --> Scheduler
  Scheduler <--> Redis
  Scheduler --> Queue["BullMQ dispatch queue"]
  Queue <--> Redis
  Queue --> Worker["Dispatch worker<br/>concurrency 10"]
  Worker <--> PG
  Worker <--> Redis

  Redis --> PubSub["Redis Pub/Sub"]
  PubSub --> Tracking
  Support --> LLM["Configured LLM API<br/>(optional)"]
```

## Order lifecycle sequence

```mermaid
sequenceDiagram
  autonumber
  actor Customer
  participant API as Express API
  participant DB as PostgreSQL
  participant Pay as Payment provider
  actor Restaurant
  participant Scheduler
  participant Q as BullMQ / Redis
  participant Worker as Dispatch worker
  actor Rider

  Customer->>API: POST /api/orders (Idempotency-Key)
  API->>DB: Insert order and idempotency response in transaction
  DB-->>API: Commit order as PLACED
  API-->>Customer: Order JSON
  Pay->>API: Signed payment.succeeded webhook
  API->>DB: Verify event id, amount, lock order, mark PAID
  DB-->>API: Commit payment and event
  Restaurant->>API: POST /api/orders/:id/status ACCEPTED
  API->>DB: Validate paid state and commit ACCEPTED
  Restaurant->>API: POST /api/orders/:id/status READY
  API->>DB: Commit READY transition
  API->>Scheduler: Wake dispatch after commit
  Scheduler->>Q: Enqueue deduplicated order/round job
  Q->>Worker: Deliver offer-order job
  Worker->>DB: Check order and create one pending offer transactionally
  Worker->>Redis: Cache offer for rider and schedule expiry
  Worker-->>Rider: Offer appears on GET /api/riders/:id/offers
  Rider->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>DB: Lock order, rider, and offer rows, then validate and assign atomically
  DB-->>API: Commit assignment, capacity, and event
  API-->>Rider: Assigned order JSON
  Rider->>API: POST /api/orders/:id/status PICKED_UP
  API->>DB: Commit pickup transition
  Rider->>API: POST /api/orders/:id/status DELIVERED
  API->>DB: Commit delivery and release capacity
```

The rider offer cache is a fast read view, not an assignment authority. The accept request always checks and changes the PostgreSQL rows in a transaction.

## PostgreSQL data model

The SQL migrations create seven application tables. The migration runner also creates `schema_migrations` at runtime to track applied SQL files. Primary keys below use UUID defaults unless noted.

| Table | Key columns and constraints | Indexes and what they protect |
|---|---|---|
| `schema_migrations` | `filename TEXT PRIMARY KEY`; `applied_at TIMESTAMPTZ NOT NULL DEFAULT now()` | The primary key prevents a migration file from being recorded twice. |
| `users` | `id UUID PRIMARY KEY`; `email TEXT NOT NULL UNIQUE`; `password_hash TEXT NOT NULL`; `role TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin'))`; `name TEXT NOT NULL`; optional `lat`, `lng NUMERIC(10,7)`; `created_at TIMESTAMPTZ NOT NULL DEFAULT now()` | Unique email prevents duplicate accounts. Role check prevents unsupported roles. |
| `riders` | `id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE`; `capacity INT NOT NULL DEFAULT 2 CHECK (capacity > 0)`; `active_count INT NOT NULL DEFAULT 0 CHECK (active_count >= 0 AND active_count <= capacity)` | The foreign key ties rider capacity to an account; the check prevents negative or over-capacity assignment counts. |
| `orders` | `id UUID PRIMARY KEY`; `customer_id UUID NOT NULL REFERENCES users(id)`; `restaurant_id UUID NOT NULL REFERENCES users(id)`; nullable `rider_id UUID REFERENCES riders(id)`; status check: `PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`; payment status check: `PENDING`, `PAID`, `FAILED`; `items JSONB NOT NULL DEFAULT '[]'`; `total NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total >= 0)`; optional pickup coordinates and required drop coordinates (`NUMERIC(10,7)`); non-null `created_at` and `updated_at` timestamps | `idx_orders_customer`, `idx_orders_restaurant`, and `idx_orders_status` support lookups. Partial index `idx_orders_ready_unassigned_oldest ON orders(created_at, id) WHERE status = 'READY' AND rider_id IS NULL` supports FIFO dispatch of eligible orders. Foreign keys prevent references to nonexistent actors/riders; checks constrain states and nonnegative totals. |
| `order_events` | `id UUID PRIMARY KEY`; `order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE`; `event TEXT NOT NULL`; nullable `actor_id UUID` (intentionally no foreign key); `data JSONB NOT NULL DEFAULT '{}'`; `created_at TIMESTAMPTZ NOT NULL DEFAULT now()` | `idx_order_events_order` supports an order's event timeline. The order foreign key removes dependent events when an order is deleted. |
| `idempotency_keys` | `id UUID PRIMARY KEY`; `customer_id UUID NOT NULL REFERENCES users(id)`; `key TEXT NOT NULL`; `body_hash TEXT NOT NULL`; `response JSONB NOT NULL DEFAULT '{}'`; `status_code INT NOT NULL DEFAULT 201`; `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`; `UNIQUE (customer_id, key)` | The unique customer/key pair arbitrates concurrent duplicate creates and scopes a key to its customer. The service compares `body_hash` to reject reuse with a different request body. |
| `offers` | `id UUID PRIMARY KEY`; `order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE`; `rider_id UUID NOT NULL REFERENCES riders(id)`; status check: `PENDING`, `ACCEPTED`, `EXPIRED`, `REJECTED`; `expires_at TIMESTAMPTZ NOT NULL`; `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`; `dispatch_round INT NOT NULL DEFAULT 0 CHECK (dispatch_round >= 0)` | Partial unique index `idx_offers_order_pending ON offers(order_id) WHERE status = 'PENDING'` allows at most one pending offer per order. Partial unique index `idx_offers_order_accepted ON offers(order_id) WHERE status = 'ACCEPTED'` allows at most one accepted offer per order ever. `idx_offers_rider` supports rider offer lookups; `idx_offers_order_round_rider(order_id, dispatch_round, rider_id)` supports round/rider history. |
| `webhook_events` | `event_id TEXT PRIMARY KEY`; `order_id UUID NOT NULL REFERENCES orders(id)`; `amount NUMERIC(12,2) NOT NULL`; `received_at TIMESTAMPTZ NOT NULL DEFAULT now()` | The primary key makes payment webhook event processing idempotent. The foreign key requires an existing order. |

The authoritative schema is in `migrations/001_initial_schema.sql`, `migrations/002_dispatch_rounds.sql`, `migrations/003_dispatch_surge.sql`, and the runtime migration-ledger creation in `src/db/migrate.js`.

## Redis keys and channels

| Key or channel | Purpose |
|---|---|
| `riders:geo` | Redis GEO index of current rider coordinates; used for nearest-rider searches. |
| `riders:lastseen` | Sorted set of rider IDs scored by last ping time; riders older than 60 seconds are treated as offline. |
| `riders:offers:<rider-id>` | Per-rider sorted set of `offer-id|order-id` members scored by expiry; normal offer polling reads this cache and ignores expired entries. |
| `riders:offers:index` | Set of rider IDs with offer-cache keys; used for cleanup/reset. |
| `dispatch:pending` | Set of READY, unassigned order IDs awaiting dispatch. |
| `dispatch:rounds` | Hash from order ID to dispatch round, so already-tried riders can be scoped to a round. |
| `dispatch:queued` | Set of stable dispatch job IDs used to count and deduplicate scheduled dispatch work. |
| `dispatch:scheduler:lock` | Short-lived token lock (`SET NX PX`) so only one scheduler instance admits a dispatch batch at a time; token-checked Lua release avoids deleting another scheduler's lock. |
| `bull:dispatch:*` | BullMQ's queue/job keys under prefix `bull` and queue name `dispatch`; these hold waiting, active, delayed, completed, and failed job state. |
| `tracking:order:<order-id>` | Pub/Sub channel for order status, assignment, and ETA updates to SSE subscribers. |
| `tracking:rider:<rider-id>` | Pub/Sub channel for live rider-location updates to SSE subscribers. |

Tracking channel names are Pub/Sub channels, not durable message history. `dispatch:debug-probe` is only used for a read-only admin capability probe and is not an application data key.

## Dispatch locking and queue bounds

### Lock order: ORDER → RIDER → OFFER

Transactions that lock all three records acquire them in the same order: **ORDER, then RIDER, then OFFER**. The order lock serializes state changes and assignment for one order; the rider lock serializes capacity changes across different orders for the same rider; the offer lock serializes accept, decline, and expiry decisions for an offer. Consistent acquisition order prevents circular waits when concurrent requests touch overlapping rows. Offer creation locks the order and rider before inserting a pending offer; partial unique indexes remain the final database-level race guard.

### Bounded dispatch queue

- READY commits, offer expiry/decline, rider capacity release, and rider comeback wake the scheduler. A five-second sweeper is a safety net.
- The scheduler checks for riders seen within the last 60 seconds before querying pending orders. With zero fresh riders, it enqueues no per-order retry jobs.
- When riders are available, it selects the oldest eligible orders first and admits at most `fresh riders × 2` scheduled `offer-order` jobs, counting existing scheduled work.
- Stable order-and-round job IDs deduplicate dispatch jobs. A no-rider job exits and leaves its order pending for a later scheduler pass instead of retrying itself.
- Dispatch job payloads are small (`orderId`, `attemptRound`). Each live offer has one delayed expiry job. Completed and failed jobs have bounded retention (100 each).

This prevents a large pile of waiting orders with no riders from multiplying into an unbounded retry queue, while preserving FIFO dispatch and the 30-second offer timeout.

## Trade-offs

- **PostgreSQL row locks vs. Redis locks:** PostgreSQL transactions and unique/check constraints decide assignment, offer state, and capacity. The Redis scheduler lock only coordinates queue admission; it is not used as a correctness boundary for assigning orders. Redis is faster for coordination, but its expiry or loss must never authorize a conflicting assignment.
- **SSE vs. WebSocket:** Tracking is server-to-client, so SSE uses ordinary authenticated HTTP and streams status/location/ETA events without a bidirectional socket protocol. Rider actions and customer requests remain normal HTTP calls. WebSockets would be more flexible for two-way real-time messaging, which this feature does not need.
- **Straight-line ETA vs. routing service:** ETA uses geographic distance, a 1.3 route multiplier, and a fixed 20 km/h speed. It is inexpensive and needs no maps provider, but does not know road networks, traffic, or turn restrictions; a routing service would be more realistic and add cost/dependency.
- **Redis-only location pings (no history):** Current coordinates and last-seen timestamps go to Redis, not PostgreSQL, so there is no SQL write per ping. This keeps frequent location writes cheap, but there is no durable location trail or historical replay.
- **Free-tier hosting limits:** The configured free web service can sleep after 15 minutes idle and may take about one minute to wake. Free compute, memory, Redis command quotas, and cold starts can affect latency and availability; live results depend on the deployed service and Redis provider.
- **In-memory Key Value:** Redis-compatible Key Value is operational state, not the durable business record. PostgreSQL is authoritative for orders and acceptance. Locations and offer polling cache are transient; BullMQ and dispatch state live in Redis and the pending dispatch set is rebuilt from PostgreSQL at startup. The configured Render Key Value policy is `noeviction`, so a full store can reject writes rather than evict arbitrary keys.
- **Why BullMQ:** Dispatch and delayed offer-expiry work run outside request handlers, with concurrency, stable job IDs, delayed jobs, queue counts, and bounded job retention. BullMQ uses the same Redis URL as its worker and queue; PostgreSQL transactions still govern the outcome.
- **Rate limits off load-test routes:** Limits are deliberately restricted to login, registration, and support/ask. Order creation, location, offer polling, accept/decline, status, webhook, and tracking are not rate limited, so the simulator and judge can exercise dispatch traffic without artificial throttling.
- **Zero prep-time assumption:** Dispatch starts at READY and the order schema has no preparation-duration field. ETA therefore reports zero remaining prep minutes; it is a routing-time approximation, not a kitchen forecast.
