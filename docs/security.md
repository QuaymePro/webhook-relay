# Security

## Threat model
- **Malicious tenant** attempts SSRF against the provider's network, resource
  exhaustion, or cross-tenant data access.
- **Compromised API key** attempts data exfiltration or disruption.
- **Network attacker** attempts to forge or replay webhook payloads to a
  customer.
- **Database compromise**: an attacker with a dump of the database should not
  get plaintext API keys or plaintext webhook signing secrets.

## Controls

### SSRF
- URL validation at endpoint create/update (`api/src/lib/ssrf.ts`): `http`/
  `https` only, no embedded credentials, DNS-resolve every address, block
  loopback/RFC1918/CGNAT/ULA by default and **always** block metadata and
  link-local ranges (`169.254.0.0/16`, `169.254.169.254`, `169.254.170.2`,
  `100.100.100.200`, `fe80::/10`, AWS IPv6 metadata `fd00:ec2::254`,
  multicast/unspecified).
- Re-validation at delivery time (`worker/internal/delivery/ssrf.go`): DNS can
  change between registration and delivery (rebinding).
- Custom `net.Dialer.Control` checks the concrete dialed IP post-resolution;
  closes the lookup-to-dial race.
- Redirects limited to 3 hops, each target re-validated before following.
- `ALLOW_PRIVATE_ENDPOINTS=true` is a dev/e2e escape hatch only; it never
  unblocks metadata/link-local ranges.
- Production hardening: network-layer egress policy denying link-local/metadata
  ranges as an independent second boundary.
- See ADR 004 for the full reasoning and test matrix.

### Tenant isolation
- Every tenant-facing query includes `tenant_id` derived from the
  authenticated API key, never from request input. Cross-tenant lookups return
  404 (not 403) so IDs cannot be probed.
- `api/test/integration/api.test.ts` asserts tenant A cannot read tenant B's
  events, deliveries, or endpoints, and that idempotency keys are per-tenant.
- Postgres Row-Level Security is a possible defence-in-depth layer (deferred;
  would require setting `app.tenant_id` per transaction on both planes).

### API key hygiene
- 32 random bytes, format `whr_live_<hex>`; stored as SHA-256 hash only.
  Plaintext is shown once at creation, never again.
- A short prefix is stored/displayed for identification in dashboards and logs
  (e.g. `whr_live_abc1...`) — not enough to authenticate.
- Constant-time comparison on verification (`crypto.timingSafeEqual` over
  fixed-length hashes).
- Keys carry explicit scopes (`endpoints:read`, `endpoints:write`,
  `events:read`, `events:write`, `deliveries:read`, `deliveries:write`) and can
  be revoked; revoked keys fail authentication immediately.
- Admin routes (`POST /v1/tenants`, API-key issuance/revocation) require a
  separate `X-Admin-Token` compared in constant time; if `ADMIN_TOKEN` is unset
  those routes return `503 admin_disabled`.

### Webhook authenticity
- `X-Webhook-Signature: v1=<hex(HMAC-SHA256(secret, "<timestamp>.<raw body>"))>`.
- Timestamp is refreshed on every attempt, so retries after long backoffs still
  carry a fresh timestamp. Customers should reject timestamps more than 5
  minutes from their clock to prevent replay of captured requests.
- Versioned prefix (`v1=`) allows future algorithm changes without breaking
  verifiers.
- `X-Webhook-Id` is the stable delivery UUID for customer-side deduplication.
- Rotation: dual-signing window via `X-Webhook-Signature-Previous` (old secret)
  alongside the new `X-Webhook-Signature`; grace window bounded (default 24h,
  max 7 days) and clearable with `gracePeriodSeconds: 0`.
- See ADR 005 for the full scheme and a known-answer test vector.

### Secrets at rest
- Endpoint signing secrets (current and previous) are encrypted with
  AES-256-GCM (`enc:v1:<iv b64>:<tag b64>:<ciphertext b64>`) using a 32-byte key
  from `SECRETS_KEY`; random 12-byte IV per encryption; auth tag verified on
  decrypt.
- `SECRETS_KEY` is mandatory in production (`NODE_ENV=production` refuses to
  boot without it). Both planes must share the same key.
- Secrets are never logged and never returned in API responses except in the
  create endpoint and rotate-secret responses.
- Production recommendation: hold `SECRETS_KEY` in a KMS/secret manager; the
  app-level format is compatible with wrapping the data key per environment.

### Input handling & resource limits
- All request bodies/params validated with Zod; unknown or malformed fields
  rejected with `400 validation_error`.
- JSON body cap 1 MiB (Fastify `bodyLimit`), event payload capped by schema.
- Error responses do not include stack traces or internal details; unexpected
  errors are logged server-side with request context and returned as generic
  `internal_error`.
- Structured logs include `tenant_id` and `request_id` but never `Authorization`
  headers, API keys, or secret plaintext.

### Known gaps / roadmap
- No per-key rate limiting in the API yet (`rate_limit_rps` on endpoints is
  stored but not enforced by the worker in this version); front with a gateway
  or add a Redis token bucket before exposing ingest to untrusted traffic.
- `ALLOW_PRIVATE_ENDPOINTS` is process-wide; a per-tenant private-CIDR allow
  list would be safer if private webhook targets are ever offered as a feature.
- Postgres RLS and audit-log tamper-evidence are not implemented.

## Reporting
Treat anything that bypasses `ValidateURL`/`NewSSRFSafeClient`, exposes a secret
through an API response or log, or crosses tenant boundaries as a security bug.
Add a regression test in `api/test/unit/ssrf.test.ts`,
`worker/internal/delivery/ssrf_test.go`, or the integration suite alongside the
fix.
