# ADR 002: Redis Streams for the Work Queue

## Status
Accepted

## Context
The dispatcher has to hand delivery IDs to a pool of stateless Go workers
(`webhook-relay` runs 2 worker replicas × 32 goroutines in the default compose
file). We need:

- **Consumer groups** so each entry is read by exactly one worker replica
  (horizontal scaling without double reads).
- **Bounded memory** — the queue must not grow without limit if workers stall.
- **Cheap recovery** from Redis loss, because Postgres already holds the truth
  (ADR 001).
- **No extra infrastructure** beyond Redis, which is already deployed.

Alternatives considered:

| Option | Why not |
|---|---|
| Redis `LIST` + `BRPOP` | No consumer groups, no pending-entry reclaim, no delivery history; a popped item is invisible. |
| Redis Pub/Sub | Fire-and-forget: a worker that is restarting loses messages, and Redis loss loses them too. |
| BullMQ / asynq / River | Framework lock-in and a second source of truth for job state; duplicates the outbox/lease state we already persist in Postgres. |
| Kafka | Excellent fit at very large scale, but operationally heavy for a single-box deployment and unnecessary once Postgres is the durability boundary. |
| Postgres-only polling (`SKIP LOCKED` every 100ms) | Works (and is our fallback), but adds constant write contention on the deliveries table; the stream reduces claim latency to a single Redis round-trip. |

## Decision
Use **Redis Streams** (`webhook:deliveries`) with a single consumer group
(`webhook-workers`):

- Dispatcher: `XADD webhook:deliveries MAXLEN ~ 100000 * delivery_id <uuid>`.
- Worker: `XREADGROUP GROUP webhook-workers <consumer> COUNT <pool> BLOCK 1s STREAMS webhook:deliveries >`.
- Entries are `XACK`ed **on receipt**, not after the HTTP call, because the
  Postgres lease (`deliveries.status='in_flight'`, `next_attempt_at=now()+lease`)
  is the recovery mechanism. Holding stream entries pending for the duration of
  an HTTP call would only delay redelivery and complicate the model.
- A stale `XAUTOCLAIM` (min-idle 30s) runs before each read as a belt-and-braces
  reclaim for any entry that somehow was read but never acked (e.g. process
  killed between `XREADGROUP` and `XACK`).
- Consumer group creation is idempotent (`XGROUP CREATE ... MKSTREAM`) and the
  worker retries it at startup and whenever Redis reports `NOGROUP` (e.g. after
  a Redis restart without persistence).
- The dispatcher is both producer and poller: on every tick it claims from the
  outbox (new events) and from due deliveries (retries, released leases,
  expired leases).

## Consequences
- **At-least-once, not exactly-once:** consumers can receive an entry more than
  once (crash between read and ack, stale autoclaim, Redis restart). That is
  safe because the worker re-reads the delivery row and the delivery status
  machine makes duplicate attempts idempotent in effect (see ADR 003).
- **Stream is bounded:** `MAXLEN ~ 100000` trims old entries; Postgres is never
  trimmed by this mechanism.
- **Redis loss is non-fatal:** the stream, group and any in-flight entries can
  vanish. The next dispatcher tick re-claims due deliveries from Postgres and
  re-adds them to a fresh stream; the worker recreates the group. Delivery is
  delayed, not lost.
- **Ordering is best-effort:** multiple workers deliver concurrently, so
  customers must not rely on ordering; if ordering matters per endpoint, it has
  to be handled at the consumer.
- **Backpressure:** the worker reads at most `WORKER_POOL_SIZE` entries per
  loop and pushes IDs into a bounded channel (`PoolSize*2`). When workers are
  saturated the channel blocks the reader, and Redis holds the backlog
  (`webhook_queue_depth`).
