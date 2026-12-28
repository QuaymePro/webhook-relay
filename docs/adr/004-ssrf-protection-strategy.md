# ADR 004: SSRF Protection Strategy

## Status
Accepted

## Context
Tenants choose the URL we send HTTP requests to. Without controls, a tenant can
register `http://169.254.169.254/latest/meta-data/` (AWS/GCP/Azure metadata),
`http://169.254.170.2/` (ECS task credentials), `http://100.100.100.200/`
(Alibaba metadata), or an internal service (`http://10.0.0.5/admin`) and turn
our worker fleet into an SSRF proxy. Responses are not returned to the tenant
directly, but delivery outcomes (`last_status_code`, `last_error`, audit
snippets) leak reachability and status; a redirect or a determined attacker can
do worse.

Threats we must handle:

1. **Direct registration** of a private / metadata / link-local IP literal.
2. **DNS names** that resolve (now or later) to such addresses.
3. **DNS rebinding**: the name resolves to a public IP during validation and to
   `127.0.0.1` when the worker actually dials.
4. **Redirects**: a legitimate customer endpoint answers `302` to
   `http://169.254.169.254/...` and the HTTP client follows it.
5. **IPv4-mapped IPv6**, hex forms, and alternate textual encodings of the same
   addresses.

## Decision
Defence in depth, enforced independently in both planes (Node on write, Go on
delivery):

1. **Validate at registration (API).** `api/src/lib/ssrf.ts` requires
   `http`/`https`, rejects URL credentials, requires a hostname, resolves every
   address, and rejects the URL if *any* resolved address is disallowed:
   - **Always blocked** (even when `ALLOW_PRIVATE_ENDPOINTS=true`):
     `169.254.0.0/16` (includes all cloud metadata), the explicit metadata IPs
     `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, IPv6 link-local
     `fe80::/10`, AWS IPv6 metadata `fd00:ec2::254`, `0.0.0.0/8`, multicast
     `224.0.0.0/4` and `ff00::/8`, broadcast.
   - **Blocked by default** (allowed only when
     `ALLOW_PRIVATE_ENDPOINTS=true`): loopback, RFC1918, CGNAT
     `100.64.0.0/10`, ULA `fc00::/7`, benchmarking/protocol ranges.
2. **Re-validate on update.** `PATCH /v1/endpoints/:id` runs the same checks
   whenever `url` changes.
3. **Re-validate at delivery time (worker).** `worker/internal/delivery/ssrf.go`
   mirrors the exact same rules (kept in lockstep and covered by mirrored unit
   tests) and runs `ValidateURL` before every attempt, because DNS can change
   between registration and delivery. A blocked URL dead-letters the delivery
   immediately with reason `ssrf_rejected` (no pointless retries).
4. **Block at dial time (anti-rebinding).** The worker's HTTP client is built
   with a custom `net.Dialer.Control` hook that runs *after* DNS resolution and
   sees the concrete `ip:port` being connected to. Even if a hostname passed
   validation and was rebound before connect, the dial is refused
   (`ErrSSRFBlocked`). This closes the lookup-then-dial race.
5. **Re-validate every redirect hop.** `http.Client.CheckRedirect` allows at most
   3 hops and calls `ValidateURL` on each new URL before following it. A
   redirect to metadata is aborted mid-flight; the delivery fails as a network
   error and eventually dead-letters.
6. **Separate network egress (production hardening, recommended).** Run workers
   with an egress policy that denies link-local/metadata ranges at the network
   layer as a second boundary independent of application code.
7. **`ALLOW_PRIVATE_ENDPOINTS` escape hatch** exists only for local dev and the
   dockerised e2e suite (where the receiver lives on the private Docker
   network). It deliberately cannot unblock metadata/link-local ranges.
   Production configuration leaves it unset/false.

## Consequences
- A tenant **cannot register** metadata targets at all; `POST /v1/endpoints`
  returns `400 ssrf_blocked`. Integration and e2e tests assert this for
  `ALLOW_PRIVATE_ENDPOINTS` both false and true.
- A customer endpoint can still be an arbitrary **public** URL; that is the
  product.
- Legitimate customers with internal webhook receivers are not supported unless
  the operator flips `ALLOW_PRIVATE_ENDPOINTS=true` (a deliberate deployment
  decision, documented as dev/e2e only). A future enhancement could be an
  allow-list of private CIDRs per tenant.
- DNS validation adds a lookup to endpoint create/update and to every delivery
  attempt. The worker's lookup is bounded by a 5s timeout and failures are
  classified as `invalid_url` → dead-letter.
- A redirect that points to a disallowed target is not a `ssrf_rejected`
  dead-letter on the first attempt; it surfaces as a `network_error` retry
  (the client aborts the redirect). It still never reaches the target. (We
  could special-case `errors.Is(err, ErrSSRFBlocked)` inside `url.Error`; left
  as a possible refinement.)

## Testing
- `api/test/unit/ssrf.test.ts` (mirrored table): IP classification, URL
  parsing, IPv4-mapped IPv6, metadata IPs with `allowPrivate=true`.
- `worker/internal/delivery/ssrf_test.go`: the same table in Go, plus
  `TestSSRFSafeClientBlocksLoopbackAtDial` (dial hook) and
  `TestSSRFSafeClientRevalidatesRedirects` (redirect validation).
- `worker/internal/delivery/deliverer_test.go`: delivery-time rejection
  produces `dead` with `ssrf_rejected`.
- `api/test/integration/api.test.ts`: registration and PATCH reject metadata,
  link-local, loopback, RFC1918, IPv6 loopback; invalid schemes.
- `e2e/tests/ssrf.test.mjs`: live stack rejects metadata/link-local at
  registration and PATCH, and a customer endpoint redirecting to
  `http://169.254.169.254/...` is never followed and dead-letters.
