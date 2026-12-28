# Architecture

![Webhook Relay architecture](./architecture.svg)

Webhook Relay is split into a **management plane** (Node.js/Fastify) and a
**delivery plane** (Go), sharing Postgres as the source of truth and Redis
Streams as an ephemeral work queue.

## Components

| Component | Language | Responsibility | Entry point |
|---|---|---|---|
| `api` | TypeScript / Fastify 5 | REST API: tenants, API keys, endpoints, event ingestion + fan-out, delivery inspection, replay, metrics, health/readiness | `api/src/server.ts` |
| `dispatcher` | Go | Claims due work from Postgres (`FOR UPDATE SKIP LOCKED`, lease), enqueues delivery IDs onto Redis Streams, maintains outbox age/queue depth metrics | `worker/cmd/dispatcher/main.go` |
| `worker` | Go | Reads the Redis consumer group, runs a bounded pool, re-validates SSRF, signs + POSTs events, records attempts/outcomes and retry schedules | `worker/cmd/worker/main.go` |
| `postgres` | PostgreSQL 16 | Durable store: events, outbox, deliveries, attempts, endpoints, tenants, API keys | `api/src/db/migrations/0000_init.sql` |
| `redis` | Redis 7 | Stream `webhook:deliveries`, consumer group `webhook-workers`; disposable | — |
| `prometheus` | Prometheus | Scrapes API (`api:3000`), dispatcher (`dispatcher:9091`), workers (`worker:9092`) and evaluates `observability/alerts.yml` | `observability/prometheus.yml` |

## Request path: event ingestion (`POST /v1/events`)

1. Fastify authenticates the bearer API key (SHA-256 lookup, constant-time
   compare), checks the `events:write` scope and resolves the tenant.
2. Zod validates `{ type, payload }`; the optional `Idempotency-Key` header is
   length-checked.
3. One Postgres transaction:
   - `INSERT INTO events ... ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`.
     If a row already exists, return the original event with `200` and
     `duplicate: true`.
   - `INSERT INTO outbox (event_id, tenant_id, status='pending')`.
   - Fan-out: `INSERT INTO deliveries (event_id, endpoint_id, ...)` for every
     **active** endpoint of the tenant whose `event_types` contains the event
     type (or is empty/wildcard), `ON CONFLICT (event_id, endpoint_id) DO
     NOTHING`.
   - `SELECT pg_notify('outbox_inserted', ...)`.
4. Return `201 { event, duplicate: false }`.

The HTTP response returns before any delivery happens. If the process dies
after commit and before responding, the client can safely retry with the same
`Idempotency-Key`.

```
Client ──POST /v1/events──▶ API ──one tx──▶ Postgres (events + outbox + deliveries)
                                             │ NOTIFY outbox_inserted
                                             ▼
                       Dispatcher ◀── LISTEN/listen+250ms poll
                           │  ClaimOutboxDeliveries (SKIP LOCKED, lease 60s)
                           │  XADD webhook:deliveries MAXLEN ~100000 delivery_id
                           ▼
Workers (consumer group) ──XREADGROUP──▶ Redis Streams
   │  bounded pool (32), per-attempt HTTP 10s, per-delivery deadline 15s
   │  ValidateURL + dial-hook SSRF check, HMAC sign, POST raw payload
   ▼
Customer endpoint ──2xx/4xx/5xx/timeout──▶ Worker records attempt + outcome ──▶ Postgres
```

## Delivery state machine

```
            dispatch                 HTTP 2xx
 pending ─────────────▶ in_flight ─────────────▶ succeeded
   ▲                       │
   │                       ├─ 408/429/5xx/network && attempt < max
   │                       │        └──────────▶ failed ──(due, next_attempt_at)──┐
   │                       │                                                      │
   │                       ├─ 4xx (other), SSRF, decrypt failure, or last attempt │
   │                       │        └──────────▶ dead  ◀── replay (pending, attempt_count=0)
   │                       │
   └──── lease expires (next_attempt_at <= now) ── ClaimDueDeliveries ─────────────┘
```

- `in_flight` is a **lease**, not a state that needs a worker heartbeat:
  `next_attempt_at = claim_time + DELIVERY_LEASE_DURATION` (default 60s). An
  expired lease is treated as due work by `ClaimDueDeliveries`, which is how
  crashed dispatchers/workers recover without a reaper process.
- `pending` deliveries are enqueued by the outbox claim; `failed` and expired
  `in_flight` deliveries are picked up by `ClaimDueDeliveries`.
- Replay resets `attempt_count` to 0 and status to `pending`, keeping the same
  delivery row (same `X-Webhook-Id`) and full `delivery_attempts` history.
- Retry delays after attempts 1..6 are `1m, 5m, 30m, 2h, 6h, 24h` ±20%;
  attempt 7 moves to `dead` (configurable via `DELIVERY_MAX_ATTEMPTS` and
  `RETRY_SCHEDULE`).

## Data model

```sql
tenants(id, name, created_at)
api_keys(id, tenant_id → tenants, key_hash UNIQUE, key_prefix, scopes TEXT[],
         revoked_at, created_at)
endpoints(id, tenant_id → tenants, url, description, secret,
          previous_secret, previous_secret_expires_at,
          event_types TEXT[], active, rate_limit_rps, created_at)
events(id, tenant_id, type, payload JSONB, idempotency_key, created_at,
       UNIQUE (tenant_id, idempotency_key))
outbox(id BIGSERIAL, event_id → events, tenant_id, status, created_at,
       dispatched_at)                       -- partial index WHERE status='pending'
deliveries(id, event_id → events, endpoint_id → endpoints, tenant_id, status,
           attempt_count, next_attempt_at, last_error, last_status_code,
           completed_at, created_at, UNIQUE (event_id, endpoint_id))
delivery_attempts(id BIGSERIAL, delivery_id → deliveries, attempt_number,
                  request_headers JSONB, response_status, response_body,
                  duration_ms, error, created_at)
```

Secrets (`endpoints.secret`, `previous_secret`) are stored encrypted as
`enc:v1:<iv>:<tag>:<ciphertext>` (AES-256-GCM). See ADR 005.

## Concurrency & backpressure

- **Dispatcher:** any number of replicas; correctness comes from
  `FOR UPDATE SKIP LOCKED` and expiring leases, not leader election.
  `DISPATCHER_BATCH_SIZE` (100) rows per claim; `DISPATCHER_POLL_INTERVAL`
  (250ms) plus `LISTEN/NOTIFY` as the wake-up path.
- **Redis Stream bound:** `MAXLEN ~ 100000` trims the stream; durable state
  remains in Postgres.
- **Worker pool:** the reader loop reads `GetDeliveries` entries at a time and
  pushes IDs into a bounded channel of size `WORKER_POOL_SIZE * 2`. When the
  pool is saturated the channel blocks the reader — backpressure propagates to
  the Redis stream instead of unbounded goroutines.
- **Graceful shutdown:** on SIGINT/SIGTERM the worker stops reading, closes the
  channel and waits for in-flight deliveries to record their outcome (bounded
  by `DELIVERY_TIMEOUT` and a shutdown timeout); the dispatcher finishes its
  current tick.
- **HTTP client (worker):** one `http.Client` per worker process with SSRF-safe
  dialer; `MaxIdleConnsPerHost = 10`, `MaxIdleConns = 200`; redirects capped at
  3 and re-validated per hop; per-attempt timeout `DELIVERY_HTTP_TIMEOUT` (10s).

## API surface

All `/v1` routes except `/v1/health`, `/v1/ready`, `/metrics` require
`Authorization: Bearer <api key>` (tenant routes) or `X-Admin-Token`
(admin bootstrap routes).

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /v1/health` | none | Liveness: process is up |
| `GET /v1/ready` | none | Readiness: checks Postgres + Redis, `503` if any is down |
| `GET /metrics` | none | Prometheus exposition |
| `POST /v1/tenants` | admin | Create tenant |
| `POST /v1/tenants/:tenantId/api-keys` | admin | Issue scoped API key (plaintext returned once) |
| `GET /v1/tenants/:tenantId/api-keys` | admin | List key metadata (prefix, scopes, revoked) |
| `DELETE /v1/tenants/:tenantId/api-keys/:keyId` | admin | Revoke key |
| `GET /v1/tenants/current` | API key | Current tenant |
| `GET /v1/endpoints` | `endpoints:read` | List endpoints (cursor pagination) |
| `GET /v1/endpoints/:id` | `endpoints:read` | Get endpoint (secrets never returned) |
| `POST /v1/endpoints` | `endpoints:write` | Create endpoint; URL validated; secret returned once |
| `PATCH /v1/endpoints/:id` | `endpoints:write` | Update url/description/event_types/active; URL re-validated |
| `DELETE /v1/endpoints/:id` | `endpoints:write` | Delete endpoint (cascades deliveries) |
| `POST /v1/endpoints/:id/rotate-secret` | `endpoints:write` | Rotate secret with optional dual-sign grace window |
| `POST /v1/events` | `events:write` | Ingest event; idempotent via `Idempotency-Key` |
| `GET /v1/events` | `events:read` | List events (filters: type; cursor pagination) |
| `GET /v1/events/:id` | `events:read` | Event with deliveries |
| `GET /v1/deliveries` | `deliveries:read` | List deliveries (filters: status, event_id, endpoint_id; pagination) |
| `GET /v1/deliveries/:id` | `deliveries:read` | Delivery + attempt audit trail |
| `POST /v1/deliveries/:id/replay` | `deliveries:write` | Replay a delivery; `409 delivery_in_flight` if currently leased |

Scopes: `endpoints:read`, `endpoints:write`, `events:read`, `events:write`,
`deliveries:read`, `deliveries:write` (and `*` wildcard issued by the seed
script).

## Observability

**API metrics**

| Metric | Labels |
|---|---|
| `webhook_api_http_requests_total` | `method`, `route`, `status` |
| `webhook_api_http_request_duration_seconds` | `method`, `route` |
| `webhook_api_events_ingested_total` | `tenant_id`, `event_type` |
| `webhook_api_events_duplicate_total` | `tenant_id` |
| `webhook_api_outbox_pending_count` | — (aggregate pending outbox rows) |

**Data-plane metrics** (dispatcher and workers on `:9091` / `:9092`)

| Metric | Labels | Meaning |
|---|---|---|
| `webhook_deliveries_attempted_total` | `tenant_id`, `outcome` ∈ {`success`, `retryable_4xx`, `terminal_4xx`, `server_error`, `network_error`, `ssrf_rejected`, `secret_decrypt_failed`} | Attempt outcomes |
| `webhook_delivery_duration_seconds` | `tenant_id` | HTTP attempt latency histogram |
| `webhook_deliveries_enqueued_total` | — | Dispatcher → Redis enqueues |
| `webhook_worker_pool_in_use` | — | Goroutines currently delivering |
| `webhook_queue_depth` | — | Approx. stream length |
| `webhook_outbox_age_seconds` | — | Age of oldest pending outbox row |

**The metric that matters most:** `webhook_outbox_age_seconds`. If it climbs
above 30s the dispatcher is behind or dead; `observability/alerts.yml` pages on
it (`WebhookOutboxAgeHigh`). Other alerts: queue depth high, worker pool
saturated, p95 delivery latency above 5s, delivery error ratio, API 5xx ratio.

**Logging:** structured JSON via Pino (API) and `slog` (Go). Every delivery log
line carries `delivery_id`, `tenant_id`, `endpoint_id`, `attempt`,
`status_code`, `duration`, and `trace_id`/`request_id` where available. Secrets,
API keys, and raw `Authorization` headers are never logged.

## Configuration reference

Shared: `DATABASE_URL`, `REDIS_URL`, `SECRETS_KEY`, `LOG_LEVEL`,
`ALLOW_PRIVATE_ENDPOINTS`.

API: `PORT` (3000), `HOST` (0.0.0.0), `NODE_ENV`, `ADMIN_TOKEN`, `DB_POOL_MAX`
(10). A complete annotated list lives in `.env.example`.

Dispatcher: `DISPATCHER_BATCH_SIZE` (100), `DISPATCHER_POLL_INTERVAL` (250ms),
`DELIVERY_LEASE_DURATION` (60s), `METRICS_ADDR` (:9091), `REDIS_STREAM`,
`REDIS_GROUP`.

Worker: `WORKER_POOL_SIZE` (32), `DELIVERY_TIMEOUT` (15s),
`DELIVERY_HTTP_TIMEOUT` (10s), `DELIVERY_MAX_ATTEMPTS` (7), `RETRY_SCHEDULE`
(default schedule; override for tests only), `CONSUMER_NAME`
(`worker-<hostname>-<pid>`), `METRICS_ADDR` (:9092).

## Deployment topology

- Single-box / local: `docker compose up --build` runs everything (see
  `docker-compose.yml`); the API runs migrations on startup
  (`node dist/db/migrate.js && node dist/server.js`).
- Production: stateless API behind a load balancer; 1–2 dispatcher replicas;
  N worker replicas (scale on `webhook_queue_depth` and
  `webhook_worker_pool_in_use`); managed Postgres with PgBouncer; managed
  Redis with persistence disabled (the stream is disposable), AOF optional for
  restart smoothness. Put egress restrictions on worker subnets.
- Workers scale horizontally with no coordination: the consumer group
  distributes stream entries and leases prevent double-processing of the same
  attempt.

## Design decisions & deep dives

- [ADR 001: PostgreSQL as source of truth, Redis as ephemeral queue](./adr/001-postgres-source-of-truth.md)
- [ADR 002: Redis Streams for the work queue](./adr/002-redis-streams-for-queue.md)
- [ADR 003: At-least-once delivery semantics](./adr/003-at-least-once-semantics.md)
- [ADR 004: SSRF protection strategy](./adr/004-ssrf-protection-strategy.md)
- [ADR 005: HMAC signing scheme and secret rotation](./adr/005-hmac-signing-scheme.md)
- [Failure modes](./failure-modes.md)
- [Scaling & cost](./scaling-and-cost.md)
- [Security](./security.md)
- [Load test results](../loadtest/RESULTS.md)

## Testing map

| Layer | Location | Needs | What it proves |
|---|---|---|---|
| API unit | `api/test/unit/*.test.ts` (92 tests) | Node only | SSRF rules, AES-GCM crypto, API-key hashing/prefixes, idempotency helpers, pagination cursors |
| API integration | `api/test/integration/api.test.ts` | Postgres | Full HTTP contract: auth/scopes, tenant isolation, SSRF on create/PATCH, ingestion/fan-out/idempotency, pagination, replay 409/404, rotation, cascade delete, metrics |
| Go unit | `worker/internal/**/*_test.go` | Go only | SSRF (incl. dial hook + redirects), signer vector, retry/jitter, deliverer outcomes, dispatcher lease reclaim/release, pool shutdown, queue handling |
| End-to-end (containerised) | `e2e/tests/{delivery,retry,ssrf,idempotency}.test.mjs` | Docker Compose | Signed delivery, fan-out, secret rotation, retries/backoff, DLQ, SSRF redirects, idempotent ingest against the live stack |
| Redis outage | `e2e/redis-failure.test.mjs` + `run-redis-failure.sh` | Docker Compose + host Node | No data loss across a Redis stop/start; delivery recovers automatically |
| Load | `loadtest/k6/ingest.js` | k6 + running stack | Ingest SLOs (p99 < 100ms, error rate < 0.1%) and bottleneck discovery |
