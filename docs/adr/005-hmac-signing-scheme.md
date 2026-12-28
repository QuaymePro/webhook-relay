# ADR 005: HMAC Signing Scheme and Secret Rotation

## Status
Accepted

## Context
Customers must be able to verify that a webhook came from Webhook Relay and was
not modified in transit. Requirements:

- Simple to verify in any language (Go, Node, Python, Ruby, ...).
- Covers the request body **and** a timestamp, so an attacker cannot replay a
  captured payload later.
- Versioned, so the algorithm can change without breaking existing customers.
- Supports **zero-downtime secret rotation**: the customer needs a window where
  deliveries signed with both the old and the new secret are accepted.
- Signing secrets must not be readable from a database dump.

## Decision

### Signature format
```
X-Webhook-Signature: v1=<hex(HMAC-SHA256(secret, "<unix_timestamp>." + raw_body))>
X-Webhook-Timestamp: <unix_timestamp seconds>
X-Webhook-Id:        <delivery UUID>
Content-Type:        application/json
User-Agent:          WebhookRelay/1.0
```

- The signed string is the decimal Unix timestamp, a literal `.`, then the
  **exact raw bytes** of the request body. The body is the event's `payload`
  JSON (as stored in Postgres `jsonb`), not an envelope; customers must verify
  against the raw bytes they received, never a re-serialized JSON object.
- The header value is versioned (`v1=`); a future algorithm would use `v2=`
  and could coexist.
- `X-Webhook-Id` is the **delivery** UUID and is stable across retries and
  replays; customers should deduplicate on it (ADR 003).

### Timestamp tolerance
Consumers should reject requests whose `X-Webhook-Timestamp` is more than
**5 minutes** away from their clock (README verification examples show the
check). This bounds the useful life of a captured request. The producer always
signs with the current attempt time (`X-Webhook-Timestamp` is refreshed on
every retry), so long backoff schedules (hours/days) still produce fresh,
acceptable timestamps.

### Secret rotation (dual signing)
`POST /v1/endpoints/:id/rotate-secret` with `{ "gracePeriodSeconds": N }`
(default 86400, max 7 days):

1. Generates a new `whsec_<64 hex>` secret and stores it encrypted.
2. Moves the current encrypted secret into `previous_secret` with
   `previous_secret_expires_at = now() + N`.
3. While `now() < previous_secret_expires_at` and a previous secret exists, the
   worker signs with the **new** secret in `X-Webhook-Signature` and the **old**
   secret in `X-Webhook-Signature-Previous` (same timestamp and body). The
   customer can deploy the new secret and verify against either header during
   the rollout.
4. With `gracePeriodSeconds: 0` the previous secret is cleared immediately and
   `X-Webhook-Signature-Previous` is no longer sent. Rotating again before the
   previous window ends replaces the previous secret (the original old secret
   is discarded — rotate at most once per rollout window).

The plaintext secret (new or previous) is **never** returned by `GET`
endpoints or included in logs; it is shown only in the create / rotate
response.

### Secrets at rest
Endpoint secrets are encrypted app-side with **AES-256-GCM** using a 32-byte
key from `SECRETS_KEY` (base64). Stored format (shared with the Go worker):

```
enc:v1:<iv base64 (12 bytes)>:<auth tag base64 (16 bytes)>:<ciphertext base64>
```

`SECRETS_KEY` is required when `NODE_ENV=production` (the API refuses to boot
without it). A shared development key is used only outside production and
must match in both planes. Legacy plaintext values (no `enc:v1:` prefix) are
still accepted by the decryptor so encryption can be rolled out gradually; new
writes are always encrypted. In production the key should be provided from a
KMS/secret manager and rotated with a re-encryption job.

## Consequences
- Verification is ~10 lines in any language using a standard HMAC library.
- Customers who do not verify the timestamp remain vulnerable to replay of old
  payloads; docs and examples make the tolerance explicit.
- A secret rotation is a two-phase customer rollout: accept either signature,
  then switch, then expire the grace window.
- If `SECRETS_KEY` is lost or rotated without re-encrypting rows, deliveries to
  affected endpoints dead-letter with `secret_decrypt_failed` (surfaced in the
  audit attempt; replayable after the key/secret is fixed). Secrets never
  appear in logs.

## Known-answer test vector
Used by both `worker/internal/delivery/signer_test.go` and
`api/test/unit/*`-style verification examples:

```
secret    = whsec_test_secret
timestamp = 1700000000
body      = {"id":"evt_1"}
signature = v1=248a374f50f943a28b0f6ab50faf9a7e7e29b710fa26df9fb1618b9bf8ea9c9a
```

## Testing
- `worker/internal/delivery/signer_test.go`: known vector, `Verify`, body or
  timestamp tampering rejected.
- `worker/internal/delivery/crypto_test.go`: encrypt/decrypt format
  compatibility, tamper/wrong-key rejection.
- `api/test/unit/crypto.test.ts`: Node side round-trip, IV randomness,
  tamper detection, malformed input.
- `api/test/integration/api.test.ts`: rotation returns new secret once, stores
  encrypted previous secret with expiry, clears on zero grace, never exposes
  secrets afterwards.
- `e2e/tests/delivery.test.mjs`: verifies signatures over the wire with the
  original and rotated secrets and asserts dual-signing during the grace
  window.
