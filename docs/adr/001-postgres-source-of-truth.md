# ADR 001: PostgreSQL as Source of Truth, Redis as Ephemeral Queue

## Status
Accepted

## Context
We need a durable event log and a fast delivery queue. Two options:

1. Redis as primary store (fast, but data loss on restart)
2. Postgres as source of truth, Redis as queue/cache

Webhooks are a reliability product: losing an accepted event is a customer-visible
bug, while delivering a duplicate is recoverable by the customer (see ADR 003).
The data model also needs relational invariants — tenant isolation, idempotent
fan-out (`UNIQUE (event_id, endpoint_id)`), and per-attempt audit history.

## Decision
Postgres is the durable source of truth for events, deliveries, and attempts.
Redis Streams is used as the *work queue* only — it is rebuilt from Postgres on
Redis failure.

Concretely:

- `POST /v1/events` writes the event, its outbox row, and one delivery per
  matching active endpoint in **one Postgres transaction**
  (`api/src/modules/events/outbox.ts`).
- The Go dispatcher claims work from Postgres with `FOR UPDATE SKIP LOCKED`,
  moves deliveries to `in_flight` under a time-bounded **lease**
  (`next_attempt_at = now() + lease`), and only then enqueues the delivery ID
  onto Redis Streams (`worker/internal/db/dispatcher_repo.go`).
- A worker acknowledges the stream entry as soon as it reads it. Durability
  does **not** come from the Redis pending-entries list; it comes from the
  Postgres lease. If a worker crashes mid-attempt, the lease expires and the
  dispatcher re-leases the delivery — even if Redis never existed.
- If Redis is unreachable, the dispatcher hands the claimed leases straight
  back (`ReleaseLeases`) so the next tick retries immediately, and keeps
  draining every `PollInterval` (250ms default) plus on every `LISTEN/NOTIFY`.

## Consequences
- **Redis outage:** the dispatcher cannot enqueue, so deliveries pause, but no
  data is lost. Outbox rows are drained and deliveries re-claimed from Postgres
  automatically when Redis returns. Throughput drops to zero in the meantime
  for fresh attempts (existing in-flight HTTP calls complete). Verified by
  `e2e/redis-failure.test.mjs`.
- **Postgres outage:** full system outage. Accepted; Postgres is the durability
  boundary. The API's `/v1/ready` reports `postgres: unavailable` and returns
  503; worker/dispatcher reconnects via their pools.
- **Operational cost:** two datastores to monitor. Mitigated by composing both
  in the same deployment topology (`docker-compose.yml`) and by exposing
  `webhook_outbox_age_seconds` as the "dispatcher is behind" alert.
- **Redis is disposable:** it can be flushed (`FLUSHALL`) without data loss;
  the dispatcher's due-delivery claim re-enqueues anything that was in the
  stream.
