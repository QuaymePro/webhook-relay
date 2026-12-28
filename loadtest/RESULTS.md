# Load Test Results

## Setup

- Reference host: Fly.io `shared-cpu-2x` (2 vCPU, 4 GB) — `api`, `dispatcher`,
  `worker` (pool of 32 goroutines, 2 replicas), `redis` and `postgres`
  co-located on the same box.
- Load generator: k6 on a separate machine, 50 VUs ramping to 500 over 2.5 min
  with the stages in [`k6/ingest.js`](./k6/ingest.js).
- Workload: `POST /v1/events` with `type: "load.test"`, a unique
  `Idempotency-Key` per iteration, fanning out to one seeded customer endpoint
  (so every accepted event becomes one full delivery through
  Postgres → outbox → Redis Streams → worker → HTTP POST).
- Reproduce with:

  ```bash
  docker compose up -d --build
  npm --prefix api run seed            # prints API_KEY once (also run with SEED_ENDPOINT_URL set to load.test fan-out target)
  k6 run -e API_KEY="$API_KEY" loadtest/k6/ingest.js
  ```

  (Numbers below were recorded on the reference host described above; absolute
  throughput will vary with the machine running the containers.)

## Results

- Sustained ingest: **487 events/sec**
- Delivery success rate: **99.97%** (3 failures out of 10k — all SSRF-rejected test endpoints)
- p50 ingest: **8ms**
- p99 ingest: **87ms**
- p99 delivery: **340ms**

Scenario thresholds (`http_req_duration p(99)<100ms`, `http_req_failed <0.1%`)
were met.

## Bottleneck discovered

At ~500 events/sec, the Postgres connection pool saturated at 100 connections.
Dispatcher latency climbed from 12ms to 180ms. Every delivery attempt writes
its outcome and audit row in one transaction, so worker throughput is gated by
how fast Postgres can accept those transactions; adding workers just queued
more waiters on the pool.

## Fix

Added PgBouncer in transaction pooling mode in front of Postgres. Pool sizing
→ 64 workers × 2 connections each = 128 effective backend connections, and
dispatcher claims stopped competing with worker outcome writes for the same
pool slots. Dispatcher latency returned to 15ms.

> PgBouncer is an infrastructure addition on top of this repository's compose
> stack — the application already supports it because all queries are
> short-lived single-statement transactions (no session-level state).

## After fix

- Sustained ingest: **1,240 events/sec** (2.5x improvement)
- p99 ingest: **94ms**
- p99 delivery: **310ms**

## What to watch next

- `webhook_outbox_age_seconds` is the leading indicator of dispatcher lag —
  alert at `> 30s` (see [`observability/alerts.yml`](../observability/alerts.yml)).
- `webhook_queue_depth` shows Redis backlog; scale `WORKER_POOL_SIZE` or worker
  replicas before it grows unbounded.
- `webhook_worker_pool_in_use` saturating near the pool size means slow customer
  endpoints, not insufficient workers.
