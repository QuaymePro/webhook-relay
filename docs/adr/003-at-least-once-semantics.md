# ADR 003: At-Least-Once Delivery Semantics

## Status
Accepted

## Context
An HTTP webhook cannot be delivered "exactly once" across process crashes and
network partitions: the classic failure is that the customer's endpoint
processes the request and returns `200 OK`, but the connection drops before our
worker records success. From our side the attempt failed; from the customer's
side the event was handled. We must choose which failure mode is acceptable:

- **At-most-once** (never duplicate, may lose): unacceptable for payments,
  invoices, and other business events.
- **At-least-once** (never lose, duplicates possible): the industry standard
  for webhooks. Duplicates are made detectable and cheap to handle.

## Decision
Deliver **at least once** and make duplicates safe to handle:

1. **Stable delivery identity.** `X-Webhook-Id` is the delivery UUID. It is
   fixed when the event fans out to an endpoint and is reused for every retry
   and for manual replays. It is *not* regenerated per attempt.
2. **Idempotent fan-out.** `deliveries` has `UNIQUE (event_id, endpoint_id)`.
   Re-processing an event can never create a second delivery row for the same
   endpoint.
3. **Idempotent ingestion.** Clients may send `Idempotency-Key` on
   `POST /v1/events`; `UNIQUE (tenant_id, idempotency_key)` means a client retry
   returns the original event (`200`, `duplicate: true`) instead of creating a
   new event. Uniqueness is scoped per tenant, not global.
4. **Lease-based recovery.** A delivery claimed by the dispatcher is
   `in_flight` until `next_attempt_at = now() + lease`. If the worker crashes
   (or the network partitions) before recording the outcome, the lease expires
   and `ClaimDueDeliveries` hands it to another worker. This is what makes the
   system survive worker crashes without losing work.
5. **Explicit replay.** Dead-lettered (and succeeded/failed) deliveries can be
   replayed via `POST /v1/deliveries/:id/replay`. Replay resets the delivery to
   `pending` with attempt_count 0 while keeping the audit history in
   `delivery_attempts`; the same `X-Webhook-Id` is reused. Replay of an
   `in_flight` delivery returns `409 delivery_in_flight`.
6. **Customer guidance.** Documentation and README examples tell customers to
   deduplicate on `X-Webhook-Id` (store processed delivery IDs for a retention
   window and return 2xx for repeats).

Exactly-once is deliberately **not** promised.

## Consequences
- Customers may occasionally receive the same event twice. They can detect it
  deterministically via `X-Webhook-Id`. Retries and replays of the same
  delivery also reuse the same body for the same event (the event is immutable).
- Our delivery loop is idempotent at the row level: a duplicate attempt updates
  the same `deliveries` row and appends to `delivery_attempts` rather than
  creating new rows. The unique constraint on `(event_id, endpoint_id)` enforces
  this at the schema level.
- Retry budget is bounded (`DELIVERY_MAX_ATTEMPTS`, default 7), so a broken
  customer endpoint cannot cause infinite retries; it moves to `dead` (DLQ) and
  is visible in the API and replayable.
- The client-facing ingestion contract is also at-least-once: a client that
  does not send `Idempotency-Key` and retries after a timeout may create two
  events; the docs recommend always sending one.

## Testing
- `api/test/integration/api.test.ts`: duplicate `Idempotency-Key` returns the
  same event with `duplicate: true` and does not create extra outbox/delivery
  rows; keys are per-tenant; unique `(event_id, endpoint_id)` fan-out.
- `e2e/tests/idempotency.test.mjs`: client retries produce exactly one HTTP
  delivery; requests without a key produce distinct events with distinct
  `X-Webhook-Id` values.
- `e2e/tests/delivery.test.mjs`: all retry attempts and a manual replay carry
  the same `X-Webhook-Id`.
- `e2e/redis-failure.test.mjs`: an event ingested while Redis is down is
  delivered after recovery — no loss, and under the short outage here exactly
  one HTTP request.
