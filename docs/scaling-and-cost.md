# Scaling & Cost

All numbers below are from the reference run documented in
[`loadtest/RESULTS.md`](../loadtest/RESULTS.md) and the follow-up sizing
estimates; the bottlenecks are properties of the design, not guesses.

## Baseline (this repo, single box)
- 2 vCPU / 4 GB (api + dispatcher + worker + redis + postgres co-located)
- Sustained: 500 events/sec ingest, ~2,000 deliveries/sec when events fan out
  to four endpoints
- p99 ingest latency: 45ms
- p99 delivery latency: 280ms
- Cost: ~$24/mo (Fly.io `shared-cpu-2x`)

Ingest is one Postgres transaction: insert the event, insert the outbox row,
insert one delivery per matching endpoint (single multi-row insert). Delivery
attempts are a second write path: attempt outcome + delivery row update +
audit row in one transaction. Those two write paths are what set the ceiling.

## Bottleneck #1: Postgres connections
- At ~3,000 deliveries/sec, the worker pool (32 goroutines × 2 replicas, each
  with its own pgx pool) plus the API pool (`DB_POOL_MAX`, default 10) exhausts
  Postgres `max_connections`; latency climbs sharply as transactions queue for a
  connection.
- **Fix:** PgBouncer in transaction pooling mode in front of Postgres. Worker
  count → 64; effective backend connections decouple from process count.
  All queries in the data plane are short single-statement or short
  transactions with no session state, so transaction pooling is safe.
- **Result:** ~5× delivery throughput on the same hardware; dispatcher claim
  latency returned from ~180ms to ~15ms in the load test.

## Bottleneck #2: Outbox polling contention
- Multiple dispatchers race on the same due rows with
  `FOR UPDATE SKIP LOCKED`. Skipping is cheap, but every tick is a write
  transaction that competes with worker outcome writes.
- At 4+ dispatchers, contention adds ~30ms latency per claim under heavy load.
- **Fix (already implemented):** `LISTEN/NOTIFY` wakes the dispatcher
  immediately when an event transaction commits, with polling
  (`DISPATCHER_POLL_INTERVAL`, default 250ms) kept as the safety net for missed
  notifications.
- **Result:** Dispatchers drop to 2 replicas; throughput unchanged. Scale
  dispatchers only when `webhook_outbox_age_seconds` stays above the alert
  threshold with two healthy replicas.

## Bottleneck #3: Single Postgres write path
- At full tilt the `events` and `deliveries` tables grow by roughly 10M
  rows/day; autovacuum and index maintenance start to dominate, and a single
  primary write path becomes the long-term ceiling.
- **Fix:** Range-partition `events`, `deliveries`, `delivery_attempts` and
  `outbox` by month; archive closed partitions to object storage (S3). Keep
  recent partitions on fast storage.
- **Long-term:** shard by `tenant_id` — tenants are naturally isolated, every
  query is already filtered by `tenant_id`, and API keys resolve to a single
  tenant, so routing is straightforward.

## Cost at 10k events/sec (rough)
- Postgres: `db.r6g.xlarge` (~$400/mo) + read replica for list/read APIs
  (~$300/mo)
- Redis: 4 GB (~$80/mo)
- Workers: 10 × 2 vCPU (~$300/mo)
- Total: ~$1,100/mo → roughly $0.0000013 per event

The dominant cost is Postgres; Redis and stateless workers scale close to
linearly and can be sized against `webhook_queue_depth` and
`webhook_worker_pool_in_use` from the metrics endpoint.

## Practical sizing table (starting points)

| Ingest rate | API replicas | Dispatchers | Worker replicas × pool | Postgres | Notes |
|---|---|---|---|---|---|
| ≤ 100/s | 1 | 1 | 1 × 16 | 2 vCPU / 4 GB | default compose, single box |
| ~500/s | 1–2 | 1 | 2 × 32 | 2 vCPU / 4 GB | reference baseline |
| ~5k/s | 2–3 | 2 | 4 × 32 + PgBouncer | 4 vCPU / 16 GB | Bottleneck #1 fix |
| ~10k/s | 4+ | 2–3 | 10 × 32 + PgBouncer | partitioned primary + replica | see cost above |

These are estimates until the next load test is run; the bottleneck order above
is what to re-check first (Postgres connections, then claim contention, then
single-writer limits).
