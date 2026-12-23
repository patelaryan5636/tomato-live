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
Verification reads each order through `GET /api/orders/:id`; rider active
orders are derived from those API responses and order statuses. The simulator
does not query the database. A double assignment is reported if successful
accept responses for one order identify conflicting riders or disagree with
the final order's `rider_id`. The process exits unsuccessfully if it observes assignment or capacity
violations, any API errors, if it cannot create or fetch every requested order,
or if any created order is not delivered before the drain period ends.
