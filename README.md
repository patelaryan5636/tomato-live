# Tomato Live

Tomato Live is a Node.js delivery-dispatch backend. It exposes order, payment,
rider location, dispatch, tracking, and support APIs. See [docs/openapi.yaml](docs/openapi.yaml)
for the API contract and [docs/PROGRESS.md](docs/PROGRESS.md) for implementation status.

## Running the simulator

The simulator seeds actors through `POST /api/eval/actors`, creates and pays
orders, advances them through restaurant and delivery states, and polls rider
offers. By default, it creates 100 riders and 300 orders spread across two
minutes. Some first offers are deliberately ignored so the dispatch timeout
and re-dispatch path is exercised.

Before running it:

1. Start the API and its PostgreSQL, Redis, and dispatch worker dependencies.
2. Ensure the target has `ENABLE_EVAL=true` and that the simulator's
   `WEBHOOK_SECRET` matches the API's secret. If unset, the script uses
   `whsec_aiopen_r2_test`.
3. Use a local or dedicated test deployment. The simulator creates persistent
   actors and orders; it does not delete test data.

Run the default scenario:

```powershell
npm.cmd run simulate
```

Set a specific API URL and scenario:

```powershell
npm.cmd run simulate -- --base-url https://your-live-link.example.com --riders 100 --orders 300 --minutes 2
```

Pacing can be reduced for a free hosting instance by increasing `--minutes`,
`--poll-interval-ms` (default `5000`), or `--location-interval-ms`, or reducing
`--order-concurrency`. For example:

```powershell
npm.cmd run simulate -- --base-url https://your-live-link.example.com --riders 100 --orders 300 --minutes 10 --poll-interval-ms 5000 --location-interval-ms 10000 --order-concurrency 2
```

Other useful options are `--rider-capacity` (default `2`), `--ignore-rate`
(default `0.1`), `--drain-seconds` (default `60`), and
`--request-timeout-ms` (default `10000`). Run `npm.cmd run simulate -- --help` to
see all options. `BASE_URL` and `WEBHOOK_SECRET` can also be supplied through
the environment.

At completion, the script prints created, assigned, and delivered order
counts, API-observed double assignments and rider capacity violations,
average and p95 READY-to-assignment time, and errors grouped by HTTP status.
It also reports average and p95 READY-to-offer, offer-to-accept, and
accept-to-delivery timings. Offer creation time is estimated by the first poll
that observes the offer, so it includes up to one polling interval of delay.
It also prints successes and failures for each workflow step (including payment
webhooks, restaurant accept/ready, offer polling/acceptance, pickup, and
delivery), plus the first failing response body with known secrets redacted.
Verification reads each order through `GET /api/orders/:id`; rider active
orders are derived from those API responses and order statuses. The simulator
does not query the database. A double assignment is reported if successful
accept responses for one order identify conflicting riders or disagree with
the final order's `rider_id`. The process exits unsuccessfully on assignment
or capacity violations, API errors, workflow-step failures, incomplete order
creation/readback, or orders left undelivered after the drain period.

## Bonus feature live checks

- **Rate limiting:** Login allows 30 failed attempts per IP per 15 minutes;
  successful logins do not count. To trigger `429`, send **31 wrong-password
  login attempts** from the same IP within 15 minutes. Registration allows 300
  requests per IP per 15 minutes (the 301st is limited). Support allows 60
  requests per authenticated user per 15 minutes (the 61st is limited). A
  `429` includes `Retry-After` and the standard `error` body. Order, location,
  offers, accept, status, webhook, and tracking routes are not rate limited.
- **Surge assignment:** With an admin token, call
  `GET /api/admin/bonus-status` to see enabled features plus the current
  `surge_level`, waiting-order count, free online rider count, and search
  radius. To trigger a level, leave several orders in `READY` while fewer riders
  are online and available. Tracking clients also receive `surge_level` in the
  initial SSE `snapshot`.
- **Batching:** Run the simulator with rider capacity 2 and a small set of
  orders whose restaurant pickups are within 1 km and whose delivery directions
  are within 45 degrees. A rider may accept the second compatible offer only
  while the capacity guard allows it. Far-apart pickups or opposite-direction
  drops are rejected as a batch.

## Live dispatch diagnosis

With an admin token, call `GET /api/admin/dispatch-debug`. It reports whether
the worker is Redis-ready, BullMQ waiting/active/delayed/failed counts, scheduled
dispatch jobs, fresh riders in Redis, `dispatch:pending` size, rolling dispatch,
request, event-loop and database-pool timing metrics, Redis memory use, server
version, and read-only `GEOSEARCH`/Lua capability probes. The endpoint returns no
connection credentials. A pending set with no queue jobs points to enqueue/queue trouble;
zero fresh riders points to location writes or the 60-second freshness window;
an unsupported Redis capability points to the backing store.

Render documents [new Key Value instances as Valkey 8 and legacy instances
(created before February 12, 2025) as Redis 6](https://render.com/docs/key-value).
[`GEOSEARCH` was added in Redis 6.2](https://redis.io/docs/latest/commands/geosearch/),
and [BullMQ requires Redis 6.2 or newer](https://docs.bullmq.io/guide/redis-tm-compatibility).
If the debug endpoint reports a version below 6.2 or
`geosearch_supported: false`, replace a legacy Key Value instance with a new
Valkey-backed instance. Queue and worker now share the same Redis connection
options and explicit BullMQ queue name/prefix; `rediss://` enables TLS through
ioredis.
