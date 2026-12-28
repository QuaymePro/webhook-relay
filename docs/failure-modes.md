# Failure Modes

What breaks, how bad it is, what the system does automatically, and how we
tested it. Every claim below maps to code and (where feasible locally) a test.

## 1. Redis dies
**Blast radius:** No new delivery attempts start; existing in-flight HTTP
deliveries finish and record their outcomes in Postgres. Event ingestion is
unaffected (it writes only Postgres).
**What happens automatically:**
- The dispatcher's `Enqueue` fails; it hands the claimed leases straight back
  with `ReleaseLeases` so retries do not wait for the 60s lease, and keeps
  attempting on every poll tick (default 250ms) and every `LISTEN/NOTIFY`.
- The worker blocks on `XREADGROUP`; go-redis reconnects in the background. When
  Redis returns without persistence, the stream and group may be gone: the
  worker recreates the group (`XGROUP CREATE ... MKSTREAM`) on `NOGROUP`, and
  the dispatcher re-adds every due delivery to the fresh stream from Postgres.
**Recovery:** Automatic. Fresh attempts resume within one poll tick after Redis
is reachable again. No event or delivery is lost because Postgres is the source
of truth (ADR 001) and the queue is rebuilt from it.
**Cost of the outage:** delivery latency stalls for the duration of the outage;
a longer-than-lease outage (60s) can also cause re-delivery if a worker had
already claimed an entry before Redis vanished, which is allowed under the
at-least-once contract (ADR 003).
**Tested in:** `e2e/redis-failure.test.mjs` (host-run: stops Redis, ingests,
asserts nothing reaches the receiver, starts Redis, asserts delivery succeeds
with a valid signature); `worker/internal/dispatcher/dispatcher_test.go`
(release-on-enqueue-failure); `worker/internal/queue/*_test.go`.

## 2. Postgres dies
**Blast radius:** Full outage. The API returns `500 internal_error` for
database-backed routes and `/v1/ready` returns `503` (`postgres: unavailable`).
The dispatcher and workers log errors and keep retrying with their pools'
reconnect logic. Nothing is acknowledged as delivered.
**Recovery:** Restore Postgres (restart or backup/PITR); API, dispatcher and
workers reconnect automatically. No manual replay of the queue is needed — the
outbox/deliveries tables are the queue.
**Accepted trade-off:** Postgres is the durability boundary. If Postgres is
gone, we cannot promise anything. See ADR 001.

## 3. Customer endpoint is slow (e.g. 30s response)
**Blast radius:** One worker goroutine is occupied until the attempt times out,
then the delivery is retried. It does not block other deliveries.
**Mitigation:**
- Per-attempt HTTP timeout `DELIVERY_HTTP_TIMEOUT` (default 10s) — the request
  is aborted at 10s and classified as a `network_error` / retryable.
- Per-delivery deadline `DELIVERY_TIMEOUT` (default 15s) covering the attempt
  plus the outcome write to Postgres.
- Bounded worker pool (`WORKER_POOL_SIZE`, default 32 goroutines per replica;
  2 replicas in compose). A slow endpoint can hold at most as many slots as
  concurrent deliveries to it, and the Redis stream absorbs the backlog.
- HTTP transport keeps at most `MaxIdleConnsPerHost = 10` idle connections per
  host (`MaxIdleConns = 200` overall), so one slow host cannot exhaust the
  connection pool.
**Residual risk:** If more than the whole pool is stuck on slow endpoints,
`webhook_worker_pool_in_use` sits at its maximum and delivery latency rises for
everyone. The alert is `WebhookWorkerPoolSaturated`; remediation is to raise
`WORKER_POOL_SIZE`/replicas or contact the customer.

## 4. Poison message (customer always returns 500)
**Blast radius:** None beyond that one delivery: each delivery is an independent
row and an independent unit of work.
**Mitigation:** Retries follow the schedule after attempts 1..6:
`1m, 5m, 30m, 2h, 6h, 24h` (±20% jitter) — about 32.5 hours nominal in total —
then attempt 7's failure moves the delivery to `status = 'dead'` with the last
error and status code preserved. The DLQ is queryable
(`GET /v1/deliveries?status=dead`) and replayable
(`POST /v1/deliveries/:id/replay`, which resets `attempt_count` and restarts the
schedule while keeping the audit history). `DELIVERY_MAX_ATTEMPTS` and
`RETRY_SCHEDULE` are configurable; the e2e suite uses
`RETRY_SCHEDULE=500ms,1s,1s,2s,2s,4s` to exercise the same state machine in
seconds.
**Tested in:** `worker/internal/delivery/retry_test.go`,
`worker/internal/delivery/deliverer_test.go`, `e2e/tests/retry.test.mjs`
(503 forever → dead after 7 attempts; 400 → dead after 1 attempt).

## 5. Duplicate delivery (network glitch after 200 OK from customer)
**Blast radius:** Customer receives the same event twice.
**Mitigation:** The at-least-once contract (ADR 003): `X-Webhook-Id` is the
stable delivery UUID across retries, lease recovery and replay; customers must
deduplicate on it. Fan-out is idempotent (`UNIQUE (event_id, endpoint_id)`), and
producer-side duplicate ingestion is prevented by `Idempotency-Key`
(`UNIQUE (tenant_id, idempotency_key)`).
**Tested in:** `e2e/tests/idempotency.test.mjs`, `e2e/tests/delivery.test.mjs`
(stable `X-Webhook-Id` across attempts and replay),
`api/test/integration/api.test.ts`.

## 6. SSRF attempt (customer registers `http://169.254.169.254/`)
**Blast radius:** None — the target is rejected at write time and never dialed.
**Mitigation:** Layered (ADR 004):
- `ValidateURL` at endpoint create and update rejects metadata, link-local,
  loopback, RFC1918, CGNAT, ULA, multicast and unspecified addresses (resolving
  all DNS answers). Metadata/link-local ranges — including IPv6 metadata
  `fd00:ec2::254` — are always blocked, even when `ALLOW_PRIVATE_ENDPOINTS=true`.
- The worker re-validates at delivery time, because DNS can change between
  registration and delivery.
- `NewSSRFSafeClient` installs a `net.Dialer.Control` hook that checks the
  concrete IP being dialed *after* DNS resolution, defeating DNS rebinding.
- Redirects are capped at 3 hops and each hop is re-validated before it is
  followed.
- Delivery-time rejection dead-letters immediately (`ssrf_rejected`), no
  pointless retries. A redirect to a blocked target aborts the hop and surfaces
  as a retryable `network_error`; it is never followed.
**Tested in:** `api/test/unit/ssrf.test.ts`,
`worker/internal/delivery/ssrf_test.go`, `api/test/integration/api.test.ts`,
`e2e/tests/ssrf.test.mjs` (metadata registration/PATCH rejected; redirect to
`http://169.254.169.254/...` never followed, delivery dead-letters).

## 7. Thundering herd (1000 endpoints fail at 00:00)
**Blast radius:** Spiky worker load and a burst of retries.
**Mitigation:** Every retry delay gets ±20% jitter
(`NextAttemptFrom`: `0.8 + 0.4*rand.Float64()`), spreading retries over a
window instead of a synchronised spike. The worker pool bounds total
concurrency regardless of how many deliveries are due, and the Redis stream
holds the backlog.

## 8. Dispatcher or worker process crashes mid-flight
**Blast radius:** In-flight work for that process pauses until its lease
expires.
**What happens automatically:**
- Dispatcher crash after claiming/leasing (before or after enqueue): the
  `deliveries` rows are `in_flight` with `next_attempt_at = claimed_at + 60s`.
  `ClaimDueDeliveries` treats expired leases as due and another dispatcher (or
  the restarted one) re-enqueues them. Outbox rows left `pending` are picked up
  by any dispatcher via `FOR UPDATE SKIP LOCKED`.
- Worker crash after reading a stream entry: the dispatcher had set the lease
  when enqueuing; after lease expiry the delivery is re-claimed and
  re-enqueued. The worker's `XAUTOCLAIM` (min-idle 30s) is a secondary net for
  read-but-unacked stream entries.
- A crash *after* the HTTP 200 but *before* recording success produces one
  duplicate on recovery — the at-least-once trade-off (ADR 003).
**Tested in:** `worker/internal/dispatcher/dispatcher_test.go` (expired lease
reclaim, concurrent dispatchers), `worker/internal/worker/pool_test.go`
(shutdown drains in-flight work).

## 9. Redis loses all data (restart without persistence / FLUSHALL)
**Blast radius:** Same as #1 — paused new attempts, no data loss.
**Recovery:** The dispatcher re-enqueues every due delivery from Postgres on
its next tick; the worker recreates the consumer group. The Redis stream is
explicitly an ephemeral queue, `MAXLEN ~ 100000`, and is never a durability
boundary.

## 10. Misconfigured encryption key (`SECRETS_KEY`) or undecryptable secret
**Blast radius:** Deliveries to endpoints whose secret cannot be decrypted
dead-letter immediately with reason `secret_decrypt_failed` (no retry storm,
no plaintext leak). If `previous_secret` fails to decrypt during a rotation
grace window, the delivery is still attempted with the new secret and a warning
is logged.
**Recovery:** Fix the key/secret and replay the dead deliveries.
**Tested in:** `worker/internal/delivery/deliverer_test.go` (decrypt failure →
dead, `secret_decrypt_failed`), `worker/internal/delivery/crypto_test.go`.
