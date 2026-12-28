# Webhook Relay

Reliable webhook delivery infrastructure for SaaS apps. **At-least-once
delivery, HMAC signing, exponential backoff, SSRF protection, replayable
failures, and idempotent ingest** — built as a polyglot Node.js + Go system with
Postgres as the durability boundary and Redis Streams as a disposable work
queue.

![Architecture](./docs/architecture.svg)

## Why this exists

Naive webhook delivery (fire-and-forget `http.Post`) loses events, retries
forever, and leaks SSRF. This service treats delivery as a first-class
reliability problem: events are committed in the same transaction that fans
them out, work is leased so crashes are recoverable, signatures are versioned
and rotatable without downtime, and the metric that matters
(`webhook_outbox_age_seconds`) is the one that gets alerted on.

## Quick start

```bash
git clone <this repo> && cd webhook-relay
cp .env.example .env            # dev defaults work out of the box
docker compose up -d --build
```

- API: <http://localhost:3000> (`GET /v1/health`, `/v1/ready`, `/metrics`)
- Prometheus: <http://localhost:9090>
- Postgres: `localhost:5432` (`relay`/`relay`), Redis: `localhost:6379`

Then create a tenant + API key, an endpoint, and send an event (the seed
script prints the API key once):

```bash
# 1. Install API deps once, then create a tenant, API key, and an optional demo
#    endpoint subscribed to invoice.paid, user.created, load.test.
#    (SEED_ENDPOINT_URL must be a public URL, or a private one if the API runs
#    with ALLOW_PRIVATE_ENDPOINTS=true, e.g. http://host.docker.internal:4000/hook)
npm --prefix api ci
SEED_ENDPOINT_URL=https://example.com/webhooks npm --prefix api run seed
#    -> prints tenant_id, api_key=whr_live_... (shown once), endpoint_id

# 2. Ingest an event (idempotent: retry with the same Idempotency-Key -> 200 duplicate)
curl -sS -X POST http://localhost:3000/v1/events \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1234-paid" \
  -d '{"type":"invoice.paid","payload":{"id":"inv_1","amount":4200}}'

# 3. Inspect delivery + per-attempt audit trail
curl -sS "http://localhost:3000/v1/deliveries?status=dead" -H "Authorization: Bearer $API_KEY"
curl -sS "http://localhost:3000/v1/deliveries/<delivery-id>" -H "Authorization: Bearer $API_KEY"

# 4. Replay a dead delivery (same X-Webhook-Id; attempt history preserved)
curl -sS -X POST "http://localhost:3000/v1/deliveries/<delivery-id>/replay" \
  -H "Authorization: Bearer $API_KEY"
```

> Endpoint URLs pointing at private/loopback addresses require
> `ALLOW_PRIVATE_ENDPOINTS=true` (dev/e2e only). Cloud metadata and link-local
> ranges stay blocked regardless. See [ADR 004](./docs/adr/004-ssrf-protection-strategy.md).

Without Docker, run pieces manually: `npm --prefix api install`, `npm --prefix api run migrate`,
`npm --prefix api run dev`; `cd worker && go run ./cmd/dispatcher` and
`go run ./cmd/worker` (both need `DATABASE_URL` and `REDIS_URL`). See
`.env.example` for every setting and `Makefile` for common tasks (`make help`).

## Core guarantees

- **At-least-once delivery** — events are never lost; duplicates are possible
  and detectable via the stable `X-Webhook-Id` header (per delivery UUID,
  reused across retries and replays). See
  [ADR 003](./docs/adr/003-at-least-once-semantics.md).
- **Signed payloads** — `X-Webhook-Signature: v1=hex(HMAC-SHA256(secret,
  "<unix_ts>." + raw_body))`, with `X-Webhook-Timestamp` refreshed on every
  attempt. Secrets rotate with a dual-sign grace window
  (`X-Webhook-Signature-Previous`). See
  [ADR 005](./docs/adr/005-hmac-signing-scheme.md).
- **Bounded retries** — 7 attempts with jittered exponential backoff
  (`1m, 5m, 30m, 2h, 6h, 24h`, ±20%), then `dead` with the last error and
  audit trail preserved; replayable via API.
- **SSRF-safe** — private/link-local/metadata targets blocked at registration,
  re-validated before every delivery, blocked post-DNS at dial time (defeats
  rebinding), and every redirect hop (max 3) re-validated. See
  [ADR 004](./docs/adr/004-ssrf-protection-strategy.md).
- **Idempotent ingest** — `Idempotency-Key` deduplicates client retries
  (`UNIQUE (tenant_id, idempotency_key)`); fan-out is idempotent
  (`UNIQUE (event_id, endpoint_id)`).
- **Durable queue that can lose Redis** — if Redis dies, deliveries pause but
  nothing is lost; the dispatcher releases leases and re-enqueues due work from
  Postgres when Redis returns. See [ADR 001](./docs/adr/001-postgres-source-of-truth.md).

## Architecture in 30 seconds

- **Node.js (management plane):** REST API, tenant/endpoint management, event
  ingestion. Fastify + Drizzle + Zod. One transaction writes the event, its
  outbox row, and one delivery per matching active endpoint.
- **Go (delivery plane):** a dispatcher and a bounded worker pool. The
  dispatcher claims work with `FOR UPDATE SKIP LOCKED` under a lease and pushes
  delivery IDs to Redis Streams; workers read the consumer group, re-validate
  the URL, sign, POST with strict timeouts, and record the attempt and next
  retry or dead-letter.
- **Postgres:** source of truth — events, outbox, deliveries, attempts,
  endpoints, tenants, API keys. Crash recovery comes from expiring leases, not
  from Redis.
- **Redis Streams:** ephemeral work queue (`webhook:deliveries`, bounded with
  `MAXLEN ~ 100000`). Safe to flush; rebuilt from Postgres.

Full component diagram, request flow, data model, API table, metrics, and
configuration: **[docs/architecture.md](./docs/architecture.md)**.

## API overview

Tenant routes use `Authorization: Bearer <api key>` with scopes
(`endpoints:read|write`, `events:read|write`, `deliveries:read|write`, or `*`).
Admin routes (`POST /v1/tenants`, `/v1/tenants/:id/api-keys`) use
`X-Admin-Token: $ADMIN_TOKEN`.

| Method & path | Purpose |
|---|---|
| `GET /v1/health` · `GET /v1/ready` · `GET /metrics` | Liveness, readiness (Postgres + Redis), Prometheus metrics |
| `POST /v1/tenants` · `POST|GET|DELETE /v1/tenants/:id/api-keys...` | Admin: tenants and scoped API keys (plaintext shown once) |
| `GET /v1/tenants/current` | Current tenant |
| `GET|POST /v1/endpoints` · `GET|PATCH|DELETE /v1/endpoints/:id` | Manage endpoints; secrets never returned after create |
| `POST /v1/endpoints/:id/rotate-secret` | Rotate signing secret (`gracePeriodSeconds`, default 24h, 0 = immediate) |
| `POST /v1/events` | Ingest event (`Idempotency-Key` optional); `201` new / `200` duplicate |
| `GET /v1/events` · `GET /v1/events/:id` | List events (filter `type`), event detail with deliveries |
| `GET /v1/deliveries` · `GET /v1/deliveries/:id` | Filter by `status`, `event_id`, `endpoint_id`; detail includes attempts |
| `POST /v1/deliveries/:id/replay` | Replay a delivery; `409 delivery_in_flight` if currently leased |

List endpoints use cursor pagination: pass `limit` and `cursor`, receive
`{ data, nextCursor }`.

## Verifying webhooks in your service

Always verify against the **raw request body bytes** (before JSON parsing) and
reject timestamps older than ~5 minutes.

**Go**

```go
func verifyWebhook(secret, timestamp, body []byte, signatureHeader string) error {
	// Reject stale timestamps to prevent replay (do this in your handler too).
	ts, err := strconv.ParseInt(string(timestamp), 10, 64)
	if err != nil || time.Since(time.Unix(ts, 0)).Abs() > 5*time.Minute {
		return errors.New("stale or missing timestamp")
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(timestamp)
	mac.Write([]byte("."))
	mac.Write(body)
	expected := "v1=" + hex.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(expected), []byte(signatureHeader)) {
		return errors.New("invalid signature")
	}
	return nil
}
```

**Node.js**

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyWebhook(secret: string, timestamp: string, rawBody: Buffer, signature: string): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const expected = 'v1=' + createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  return expected.length === signature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}
```

During a **secret rotation**, accept a signature matching either
`X-Webhook-Signature` (new secret) or `X-Webhook-Signature-Previous` (old
secret) until the grace window ends. Deduplicate on `X-Webhook-Id` (store
processed delivery IDs for a retention window and return 2xx for repeats).

Known-answer vector for your tests: secret `whsec_test_secret`, timestamp
`1700000000`, body `{"id":"evt_1"}` →
`v1=248a374f50f943a28b0f6ab50faf9a7e7e29b710fa26df9fb1618b9bf8ea9c9a`.

## Design docs

- [ADR 001: PostgreSQL as source of truth, Redis as ephemeral queue](./docs/adr/001-postgres-source-of-truth.md)
- [ADR 002: Redis Streams for the work queue](./docs/adr/002-redis-streams-for-queue.md)
- [ADR 003: At-least-once semantics](./docs/adr/003-at-least-once-semantics.md)
- [ADR 004: SSRF protection strategy](./docs/adr/004-ssrf-protection-strategy.md)
- [ADR 005: HMAC signing scheme and secret rotation](./docs/adr/005-hmac-signing-scheme.md)
- [Architecture: components, flows, state machine, metrics](./docs/architecture.md)
- [Failure modes: what breaks, blast radius, recovery, tests](./docs/failure-modes.md)
- [Scaling & cost: bottlenecks, fixes, sizing, $/event](./docs/scaling-and-cost.md)
- [Security: threat model and controls](./docs/security.md)

## Load test results

See [loadtest/RESULTS.md](./loadtest/RESULTS.md) — 1,240 events/sec sustained
on a 2-vCPU box after identifying and fixing a Postgres connection-pool
bottleneck with PgBouncer, with the before/after numbers documented.

```bash
API_KEY=whr_live_... k6 run -e API_KEY="$API_KEY" loadtest/k6/ingest.js
```

## Testing

```bash
make test              # API unit tests (92) + Go unit tests (no external services)
make typecheck         # TypeScript typecheck
make vet               # go vet
make test-integration  # API integration tests against Postgres (npm run test:integration)
make test-e2e          # containerised end-to-end: delivery, retry, SSRF, idempotency
sh e2e/run-redis-failure.sh   # host-side Redis outage test (needs Docker CLI + node)
```

| Suite | Location | Notes |
|---|---|---|
| API unit (92 tests) | `api/test/unit/` | SSRF rules (incl. `fd00:ec2::254`), AES-GCM crypto, API key hashing, idempotency helpers, pagination |
| API integration | `api/test/integration/api.test.ts` | Needs Postgres; runs `npm run test:integration` (or sets `INTEGRATION=1`). Migrations run automatically |
| Go unit | `worker/internal/**/*_test.go` | SSRF dial hook + redirect validation, signer vector, retry jitter, deliverer outcomes, dispatcher lease reclaim, pool shutdown |
| End-to-end | `e2e/tests/{delivery,retry,ssrf,idempotency}.test.mjs` | Live compose stack with a controllable mock receiver (`e2e/receiver/server.mjs`); uses a fast `RETRY_SCHEDULE` |
| Redis outage | `e2e/redis-failure.test.mjs` | Stops/starts Redis via Docker; asserts no data loss and automatic recovery |
| Load | `loadtest/k6/ingest.js` | k6 thresholds: p99 < 100ms, error rate < 0.1% |

Integration tests expect `DATABASE_URL` and `ADMIN_TOKEN` (defaults are applied
when run via `npm run test:integration`; Postgres must be reachable). CI runs
unit + integration for the API, vet + tests for Go, and both e2e jobs.

## Observability

- **API:** `webhook_api_http_requests_total{method,route,status}`,
  `webhook_api_http_request_duration_seconds`, `webhook_api_events_ingested_total{tenant_id,event_type}`,
  `webhook_api_events_duplicate_total{tenant_id}`, `webhook_api_outbox_pending_count`.
- **Dispatcher / workers:** `webhook_deliveries_attempted_total{tenant_id,outcome}`,
  `webhook_delivery_duration_seconds{tenant_id}`, `webhook_deliveries_enqueued_total`,
  `webhook_worker_pool_in_use`, `webhook_queue_depth`,
  `webhook_outbox_age_seconds`.
- **Alerting:** `observability/alerts.yml` (outbox age > 30s critical, queue
  depth, worker pool saturation, p95 delivery latency > 5s, delivery error
  ratio, API 5xx ratio).
- **Logs:** JSON via Pino (API) and `slog` (Go); delivery lines carry
  `delivery_id`, `tenant_id`, `endpoint_id`, `attempt`, `status_code`,
  `duration`. Secrets and API keys are never logged.

## Project structure

```
webhook-relay/
├── api/                      # Node.js management plane (Fastify + Drizzle + Zod)
│   ├── src/
│   │   ├── config/           # env parsing/validation
│   │   ├── db/               # pool, schema, SQL migrations, migrator
│   │   ├── lib/              # crypto, ssrf, idempotency, pagination, errors, logger, validation
│   │   ├── modules/          # auth, tenants, endpoints, events+outbox, deliveries/replay
│   │   ├── plugins/          # /metrics, /health, /ready
│   │   ├── app.ts            # route registration + error handling
│   │   └── server.ts         # entrypoint + graceful shutdown
│   └── test/                 # unit (no deps) + integration (Postgres)
├── worker/                   # Go delivery plane
│   ├── cmd/{dispatcher,worker}/
│   └── internal/
│       ├── config/ db/       # env, pgx pools, claim/lease SQL, delivery/attempt SQL
│       ├── delivery/         # ssrf, signer, crypto, retry, deliverer, repo
│       ├── dispatcher/       # outbox poller + Redis Streams producer
│       ├── queue/            # Redis Streams consumer + outbox poller helpers
│       ├── worker/           # bounded worker pool + graceful drain
│       └── observability/    # Prometheus registry + slog setup
├── e2e/                      # docker-compose e2e stack, mock receiver, tests, redis-outage test
├── loadtest/                 # k6 script + RESULTS.md
├── docs/                     # ADRs 001–005, architecture (+SVG), failure-modes, scaling, security
├── observability/            # prometheus.yml + alerts.yml
├── scripts/                  # seed.ts, migrate.sh
├── docker-compose.yml        # postgres, redis, api, dispatcher, worker×2, prometheus
├── .github/workflows/        # api-ci.yml, worker-ci.yml, e2e.yml
├── .env.example
└── Makefile
```

## Design trade-offs & known gaps

- **At-least-once, not exactly-once** — a crash after a customer returns 200
  can duplicate a delivery; dedupe on `X-Webhook-Id`. This is deliberate
  ([ADR 003](./docs/adr/003-at-least-once-semantics.md)).
- **Private webhook targets are disabled by default** — internal receivers are
  a deployment decision (`ALLOW_PRIVATE_ENDPOINTS=true`, dev/e2e only); a
  per-tenant private-CIDR allow list is future work.
- **PgBouncer** is documented as the scaling fix and required beyond the
  baseline (see [scaling & cost](./docs/scaling-and-cost.md)); it is not part
  of the default compose file.
- **Per-key rate limiting** is not enforced yet (`endpoints.rate_limit_rps` is
  stored for a future token-bucket limiter); use a gateway in front of the API
  until then.
- **Ordering is best-effort** — deliveries run concurrently; consumers must not
  rely on per-endpoint ordering.

## License

MIT (sample project).
