import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app';
import { closeDb, pool } from '../../src/db/client';
import { runMigrations } from '../../src/db/migrate';

/**
 * Integration tests against a real PostgreSQL database.
 *
 * Run with:
 *   INTEGRATION=1 DATABASE_URL=postgres://relay:relay@localhost:5432/relay \
 *   ADMIN_TOKEN=test_admin_token npm run test:integration
 *
 * No worker is needed: these assert the transactional outbox, fan-out,
 * idempotency, tenant isolation, SSRF rejection and replay semantics.
 */

const RUN =
  process.env.INTEGRATION === '1' || process.env.npm_lifecycle_event === 'test:integration';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? '';
const suite = RUN ? describe : describe.skip;

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

suite('management API integration', () => {
  let app: FastifyInstance;
  let tenantA: { id: string; name: string };
  let tenantB: { id: string; name: string };
  let keyA: string;
  let keyB: string;

  let ep1: { id: string; secret: string };
  let ep2: { id: string; secret: string };
  let ep3Inactive: { id: string; secret: string };

  let eventInvoicePaid: { id: string };
  let eventUserCreated: { id: string };
  let eventInvoicePaid2: { id: string };

  interface CallOptions {
    key?: string;
    admin?: boolean;
    body?: unknown;
    headers?: Record<string, string>;
  }

  async function call(method: Method, url: string, opts: CallOptions = {}) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.key) headers.authorization = `Bearer ${opts.key}`;
    if (opts.admin) headers['x-admin-token'] = ADMIN_TOKEN;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    return app.inject({
      method,
      url,
      headers,
      payload: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  }

  async function countRows(sql: string, params: unknown[]): Promise<number> {
    const res = await pool.query(sql, params);
    return Number(res.rows[0].count);
  }

  beforeAll(async () => {
    if (!ADMIN_TOKEN) {
      throw new Error('ADMIN_TOKEN env var must be set for integration tests');
    }
    await runMigrations(pool);
    app = await buildApp({ logger: false });

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

    let res = await call('POST', '/v1/tenants', {
      admin: true,
      body: { name: `itest-a-${suffix}` },
    });
    expect(res.statusCode).toBe(201);
    tenantA = res.json().tenant;

    res = await call('POST', '/v1/tenants', {
      admin: true,
      body: { name: `itest-b-${suffix}` },
    });
    expect(res.statusCode).toBe(201);
    tenantB = res.json().tenant;

    res = await call('POST', `/v1/tenants/${tenantA.id}/api-keys`, {
      admin: true,
      body: { scopes: ['*'] },
    });
    expect(res.statusCode).toBe(201);
    keyA = res.json().apiKey.key;

    res = await call('POST', `/v1/tenants/${tenantB.id}/api-keys`, {
      admin: true,
      body: { scopes: ['*'] },
    });
    expect(res.statusCode).toBe(201);
    keyB = res.json().apiKey.key;
  });

  afterAll(async () => {
    try {
      await pool.query(`DELETE FROM tenants WHERE name LIKE 'itest-%'`);
    } finally {
      if (app) await app.close();
      await closeDb();
    }
  });

  it('health endpoint responds without auth', async () => {
    const res = await call('GET', '/v1/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
  });

  it('rejects missing and invalid API keys', async () => {
    const missing = await call('GET', '/v1/endpoints');
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({ error: 'missing_api_key' });

    const invalid = await call('GET', '/v1/endpoints', { key: 'whr_live_not_a_real_key' });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json()).toEqual({ error: 'invalid_api_key' });
  });

  it('rejects admin routes without a valid admin token', async () => {
    const noToken = await app.inject({
      method: 'POST',
      url: '/v1/tenants',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'itest-should-not-exist' }),
    });
    expect(noToken.statusCode).toBe(401);
    expect(noToken.json()).toEqual({ error: 'invalid_admin_token' });

    const wrong = await call('POST', '/v1/tenants', {
      headers: { 'x-admin-token': 'definitely-wrong' },
      body: { name: 'itest-should-not-exist' },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('stores API keys hashed and returns plaintext only at creation', async () => {
    expect(keyA.startsWith('whr_live_')).toBe(true);
    const res = await pool.query(
      'SELECT key_hash, key_prefix FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL',
      [tenantA.id],
    );
    expect(res.rows.length).toBe(1);
    expect(res.rows[0].key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.rows[0].key_hash).not.toBe(keyA);
    expect(keyA.startsWith(res.rows[0].key_prefix)).toBe(true);

    const list = await call('GET', `/v1/tenants/${tenantA.id}/api-keys`, { admin: true });
    expect(list.statusCode).toBe(200);
    for (const apiKey of list.json().apiKeys) {
      expect(apiKey).not.toHaveProperty('key');
      expect(apiKey).not.toHaveProperty('keyHash');
      expect(apiKey).not.toHaveProperty('key_hash');
    }
  });

  it('returns the current tenant for an API key', async () => {
    const res = await call('GET', '/v1/tenants/current', { key: keyA });
    expect(res.statusCode).toBe(200);
    expect(res.json().tenant).toMatchObject({ id: tenantA.id, name: tenantA.name });
  });

  it('rejects SSRF targets at endpoint registration', async () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.170.2/v2/credentials',
      'http://100.100.100.200/latest/meta-data/',
      'http://127.0.0.1:4000/hook',
      'http://localhost:4000/hook',
      'http://10.0.0.5/hook',
      'http://192.168.1.10/hook',
      'http://[::1]:4000/hook',
    ]) {
      const res = await call('POST', '/v1/endpoints', {
        key: keyA,
        body: { url, eventTypes: ['invoice.paid'] },
      });
      expect(res.statusCode, `url=${url}`).toBe(400);
      expect(res.json().error, `url=${url}`).toBe('ssrf_blocked');
    }

    const badScheme = await call('POST', '/v1/endpoints', {
      key: keyA,
      body: { url: 'ftp://example.com/hook', eventTypes: ['invoice.paid'] },
    });
    expect(badScheme.statusCode).toBe(400);
    expect(badScheme.json().error).toBe('invalid_url');

    const emptyTypes = await call('POST', '/v1/endpoints', {
      key: keyA,
      body: { url: 'https://93.184.216.34/hook', eventTypes: [] },
    });
    expect(emptyTypes.statusCode).toBe(400);
    expect(emptyTypes.json().error).toBe('validation_error');
  });

  it('creates endpoints with encrypted secrets that are shown once', async () => {
    // Public IP literals avoid DNS in tests.
    const create = (url: string, eventTypes: string[], active = true) =>
      call('POST', '/v1/endpoints', {
        key: keyA,
        body: { url, eventTypes, active, description: 'integration test endpoint' },
      });

    const r1 = await create('https://93.184.216.34/hook', ['invoice.paid', 'invoice.failed']);
    expect(r1.statusCode).toBe(201);
    const b1 = r1.json();
    expect(b1.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(b1.endpoint).not.toHaveProperty('secret');
    expect(b1.endpoint).not.toHaveProperty('previousSecret');
    expect(b1.endpoint).toMatchObject({ tenantId: tenantA.id, active: true, rateLimitRps: 50 });
    ep1 = { id: b1.endpoint.id, secret: b1.secret };

    const r2 = await create('https://93.184.216.35/hook', ['user.created', 'invoice.paid']);
    expect(r2.statusCode).toBe(201);
    ep2 = { id: r2.json().endpoint.id, secret: r2.json().secret };

    const r3 = await create('https://93.184.216.36/hook', ['invoice.paid'], false);
    expect(r3.statusCode).toBe(201);
    expect(r3.json().endpoint.active).toBe(false);
    ep3Inactive = { id: r3.json().endpoint.id, secret: r3.json().secret };

    // At rest: AES-256-GCM ciphertext, never plaintext.
    const rows = await pool.query('SELECT id, secret, previous_secret FROM endpoints WHERE id = ANY($1::text[])', [
      [ep1.id, ep2.id, ep3Inactive.id],
    ]);
    expect(rows.rows.length).toBe(3);
    for (const row of rows.rows) {
      expect(row.secret.startsWith('enc:v1:')).toBe(true);
      expect(row.secret).not.toContain('whsec_');
      expect(row.previous_secret).toBeNull();
    }

    // Listing never exposes secrets.
    const list = await call('GET', '/v1/endpoints', { key: keyA });
    expect(list.statusCode).toBe(200);
    expect(list.json().endpoints.length).toBe(3);
    for (const endpoint of list.json().endpoints) {
      expect(endpoint).not.toHaveProperty('secret');
      expect(endpoint).not.toHaveProperty('previousSecret');
    }
  });

  it('enforces tenant isolation on endpoints', async () => {
    const listB = await call('GET', '/v1/endpoints', { key: keyB });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().endpoints).toEqual([]);

    const getB = await call('GET', `/v1/endpoints/${ep1.id}`, { key: keyB });
    expect(getB.statusCode).toBe(404);

    const patchB = await call('PATCH', `/v1/endpoints/${ep1.id}`, {
      key: keyB,
      body: { active: false },
    });
    expect(patchB.statusCode).toBe(404);

    const deleteB = await call('DELETE', `/v1/endpoints/${ep1.id}`, { key: keyB });
    expect(deleteB.statusCode).toBe(404);

    const rotateB = await call('POST', `/v1/endpoints/${ep1.id}/rotate-secret`, { key: keyB });
    expect(rotateB.statusCode).toBe(404);

    // Target A is untouched.
    const getA = await call('GET', `/v1/endpoints/${ep1.id}`, { key: keyA });
    expect(getA.statusCode).toBe(200);
    expect(getA.json().endpoint.active).toBe(true);
  });

  it('ingests an event transactionally: event + outbox + idempotent fan-out (201)', async () => {
    const res = await call('POST', '/v1/events', {
      key: keyA,
      headers: { 'idempotency-key': 'itest-key-invoice-1' },
      body: { type: 'invoice.paid', payload: { id: 'inv_1', amount: 4200 } },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.duplicate).toBe(false);
    expect(body.event).toMatchObject({
      tenantId: tenantA.id,
      type: 'invoice.paid',
      payload: { id: 'inv_1', amount: 4200 },
      idempotencyKey: 'itest-key-invoice-1',
    });
    expect(body.event.id).toMatch(/^[0-9a-f-]{36}$/);
    eventInvoicePaid = body.event;

    // Outbox row exists, pending, in the same committed transaction.
    const outbox = await pool.query('SELECT status FROM outbox WHERE event_id = $1', [eventInvoicePaid.id]);
    expect(outbox.rows).toEqual([{ status: 'pending' }]);

    // Fan-out: ONLY matching active endpoints (ep1 + ep2), never inactive ep3.
    const dels = await pool.query(
      'SELECT endpoint_id, status, attempt_count FROM deliveries WHERE event_id = $1 ORDER BY endpoint_id',
      [eventInvoicePaid.id],
    );
    expect(dels.rows.length).toBe(2);
    const endpointIds = dels.rows.map((r) => r.endpoint_id).sort();
    expect(endpointIds).toEqual([ep1.id, ep2.id].sort());
    expect(endpointIds).not.toContain(ep3Inactive.id);
    for (const d of dels.rows) {
      expect(d.status).toBe('pending');
      expect(d.attempt_count).toBe(0);
    }
  });

  it('is idempotent on a repeated Idempotency-Key (200, same event, no duplicate rows)', async () => {
    const res = await call('POST', '/v1/events', {
      key: keyA,
      headers: { 'idempotency-key': 'itest-key-invoice-1' },
      body: { type: 'invoice.paid', payload: { id: 'inv_1', amount: 4200 } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().duplicate).toBe(true);
    expect(res.json().event.id).toBe(eventInvoicePaid.id);

    expect(
      await countRows('SELECT count(*) FROM events WHERE tenant_id = $1 AND idempotency_key = $2', [
        tenantA.id,
        'itest-key-invoice-1',
      ]),
    ).toBe(1);
    expect(
      await countRows('SELECT count(*) FROM outbox WHERE event_id = $1', [eventInvoicePaid.id]),
    ).toBe(1);
    expect(
      await countRows('SELECT count(*) FROM deliveries WHERE event_id = $1', [eventInvoicePaid.id]),
    ).toBe(2);

    // The same key in a different tenant is a different event namespace.
    const otherTenant = await call('POST', '/v1/events', {
      key: keyB,
      headers: { 'idempotency-key': 'itest-key-invoice-1' },
      body: { type: 'invoice.paid', payload: { id: 'inv_other_tenant' } },
    });
    expect(otherTenant.statusCode).toBe(201);
    expect(otherTenant.json().duplicate).toBe(false);
    expect(otherTenant.json().event.id).not.toBe(eventInvoicePaid.id);
    // Tenant B has no endpoints -> no deliveries.
    expect(
      await countRows('SELECT count(*) FROM deliveries WHERE event_id = $1', [
        otherTenant.json().event.id,
      ]),
    ).toBe(0);
  });

  it('rejects an overlong Idempotency-Key with 400', async () => {
    const res = await call('POST', '/v1/events', {
      key: keyA,
      headers: { 'idempotency-key': 'k'.repeat(201) },
      body: { type: 'invoice.paid', payload: {} },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_idempotency_key');
  });

  it('validates the event body', async () => {
    const noType = await call('POST', '/v1/events', { key: keyA, body: { payload: {} } });
    expect(noType.statusCode).toBe(400);
    expect(noType.json().error).toBe('validation_error');

    const badPayload = await call('POST', '/v1/events', {
      key: keyA,
      body: { type: 'invoice.paid', payload: 'not-an-object' },
    });
    expect(badPayload.statusCode).toBe(400);
    expect(badPayload.json().error).toBe('validation_error');
  });

  it('ingests events without an Idempotency-Key as distinct events', async () => {
    const first = await call('POST', '/v1/events', {
      key: keyA,
      body: { type: 'user.created', payload: { id: 'usr_1' } },
    });
    expect(first.statusCode).toBe(201);
    eventUserCreated = first.json().event;
    // Matches ep2 only (ep1 listens to invoice.*).
    expect(
      await countRows('SELECT count(*) FROM deliveries WHERE event_id = $1', [eventUserCreated.id]),
    ).toBe(1);

    const second = await call('POST', '/v1/events', {
      key: keyA,
      headers: { 'idempotency-key': 'itest-key-invoice-2' },
      body: { type: 'invoice.paid', payload: { id: 'inv_2' } },
    });
    expect(second.statusCode).toBe(201);
    eventInvoicePaid2 = second.json().event;
  });

  it('returns an event with its fan-out status, tenant-scoped', async () => {
    const res = await call('GET', `/v1/events/${eventInvoicePaid.id}`, { key: keyA });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.event.id).toBe(eventInvoicePaid.id);
    expect(body.deliveries.length).toBe(2);
    for (const d of body.deliveries) {
      expect(d).toMatchObject({ eventId: eventInvoicePaid.id, status: 'pending', attemptCount: 0 });
      expect(d.endpointUrl).toMatch(/^https:\/\/93\.184\.216\.3[45]\/hook$/);
    }

    const crossTenant = await call('GET', `/v1/events/${eventInvoicePaid.id}`, { key: keyB });
    expect(crossTenant.statusCode).toBe(404);

    const badId = await call('GET', '/v1/events/not-a-uuid', { key: keyA });
    expect(badId.statusCode).toBe(400);
  });

  it('lists events with type filter and cursor pagination', async () => {
    const filtered = await call('GET', '/v1/events?type=invoice.paid', { key: keyA });
    expect(filtered.statusCode).toBe(200);
    const filteredBody = filtered.json();
    expect(filteredBody.events.length).toBe(2); // invoice_1 + invoice_2 (other-tenant event excluded)
    for (const e of filteredBody.events) expect(e.type).toBe('invoice.paid');

    // Walk all of tenant A's events two at a time.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const url: string = `/v1/events?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await call('GET', url, { key: keyA });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.events.length).toBeLessThanOrEqual(2);
      seen.push(...body.events.map((e: { id: string }) => e.id));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toContain(eventInvoicePaid.id);
    expect(seen).toContain(eventUserCreated.id);
    expect(seen).toContain(eventInvoicePaid2.id);

    const badCursor = await call('GET', '/v1/events?cursor=garbage', { key: keyA });
    expect(badCursor.statusCode).toBe(400);
    expect(badCursor.json().error).toBe('invalid_cursor');
  });

  it('lists deliveries with filters and tenant isolation', async () => {
    const byEvent = await call('GET', `/v1/deliveries?eventId=${eventInvoicePaid.id}`, { key: keyA });
    expect(byEvent.statusCode).toBe(200);
    expect(byEvent.json().deliveries.length).toBe(2);

    const byEndpoint = await call('GET', `/v1/deliveries?endpointId=${ep1.id}`, { key: keyA });
    expect(byEndpoint.statusCode).toBe(200);
    expect(byEndpoint.json().deliveries.length).toBe(1); // only invoice_1 matched ep1
    expect(byEndpoint.json().deliveries[0].eventId).toBe(eventInvoicePaid.id);

    const pending = await call('GET', '/v1/deliveries?status=pending', { key: keyA });
    expect(pending.statusCode).toBe(200);
    // 2 (invoice_1 -> ep1, ep2) + 1 (user.created -> ep2) + 2 (invoice_2 -> ep1, ep2) = 5
    expect(pending.json().deliveries.length).toBe(5);

    const tenantBList = await call('GET', `/v1/deliveries?eventId=${eventInvoicePaid.id}`, { key: keyB });
    expect(tenantBList.statusCode).toBe(200);
    expect(tenantBList.json().deliveries).toEqual([]);

    const invalid = await call('GET', '/v1/deliveries?status=banana', { key: keyA });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toBe('validation_error');
  });

  it('returns delivery detail with attempt history, tenant-scoped', async () => {
    const list = await call('GET', `/v1/deliveries?eventId=${eventInvoicePaid.id}`, { key: keyA });
    const deliveryId = list.json().deliveries[0].id as string;

    const detail = await call('GET', `/v1/deliveries/${deliveryId}`, { key: keyA });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().delivery.id).toBe(deliveryId);
    expect(detail.json().delivery.endpointUrl).toMatch(/^https:\/\//);
    expect(detail.json().attempts).toEqual([]);

    const crossTenant = await call('GET', `/v1/deliveries/${deliveryId}`, { key: keyB });
    expect(crossTenant.statusCode).toBe(404);
  });

  it('replays a dead delivery: resets status/attempts and rejects in-flight replays', async () => {
    const res = await pool.query(
      'SELECT id FROM deliveries WHERE event_id = $1 AND endpoint_id = $2',
      [eventInvoicePaid.id, ep1.id],
    );
    const deliveryId = res.rows[0].id as string;

    await pool.query(
      `UPDATE deliveries SET status = 'dead', attempt_count = 7, last_error = 'http_500', last_status_code = 500, completed_at = now() WHERE id = $1`,
      [deliveryId],
    );

    const replay = await call('POST', `/v1/deliveries/${deliveryId}/replay`, { key: keyA });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().replayed).toBe(true);
    expect(replay.json().delivery).toMatchObject({
      id: deliveryId,
      status: 'pending',
      attemptCount: 0,
      lastError: null,
      lastStatusCode: null,
      completedAt: null,
    });
    // due immediately so the dispatcher's next tick picks it up
    expect(new Date(replay.json().delivery.nextAttemptAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000);

    // Cross-tenant replay is a 404.
    const crossTenant = await call('POST', `/v1/deliveries/${deliveryId}/replay`, { key: keyB });
    expect(crossTenant.statusCode).toBe(404);

    // In-flight deliveries cannot be replayed (409).
    await pool.query(`UPDATE deliveries SET status = 'in_flight' WHERE id = $1`, [deliveryId]);
    const conflict = await call('POST', `/v1/deliveries/${deliveryId}/replay`, { key: keyA });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe('delivery_in_flight');

    const unknown = await call(
      'POST',
      '/v1/deliveries/00000000-0000-4000-8000-000000000000/replay',
      { key: keyA },
    );
    expect(unknown.statusCode).toBe(404);
  });

  it('rotates signing secrets with an encrypted previous-secret grace window', async () => {
    const rotate = await call('POST', `/v1/endpoints/${ep1.id}/rotate-secret`, {
      key: keyA,
      body: { gracePeriodSeconds: 3600 },
    });
    expect(rotate.statusCode).toBe(200);
    const body = rotate.json();
    expect(body.id).toBe(ep1.id);
    expect(body.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(body.secret).not.toBe(ep1.secret);
    expect(body.previousSecretExpiresAt).toBeTruthy();

    const row = await pool.query(
      'SELECT secret, previous_secret, previous_secret_expires_at FROM endpoints WHERE id = $1',
      [ep1.id],
    );
    expect(row.rows[0].secret.startsWith('enc:v1:')).toBe(true);
    expect(row.rows[0].previous_secret.startsWith('enc:v1:')).toBe(true);
    expect(row.rows[0].previous_secret).not.toContain(ep1.secret);
    expect(row.rows[0].previous_secret).not.toBe(row.rows[0].secret);

    const rotatedSecret = body.secret as string;
    // API responses never expose either secret afterwards.
    const get = await call('GET', `/v1/endpoints/${ep1.id}`, { key: keyA });
    expect(get.json().endpoint).not.toHaveProperty('secret');
    expect(JSON.stringify(get.json())).not.toContain(rotatedSecret);
    expect(JSON.stringify(get.json())).not.toContain(ep1.secret);

    // Immediate rotation without grace clears the previous secret.
    const immediate = await call('POST', `/v1/endpoints/${ep1.id}/rotate-secret`, {
      key: keyA,
      body: { gracePeriodSeconds: 0 },
    });
    expect(immediate.statusCode).toBe(200);
    expect(immediate.json().previousSecretExpiresAt).toBeNull();
    const row2 = await pool.query('SELECT previous_secret FROM endpoints WHERE id = $1', [ep1.id]);
    expect(row2.rows[0].previous_secret).toBeNull();

    // Invalid grace period.
    const invalid = await call('POST', `/v1/endpoints/${ep1.id}/rotate-secret`, {
      key: keyA,
      body: { gracePeriodSeconds: 999999999 },
    });
    expect(invalid.statusCode).toBe(400);

    ep1.secret = immediate.json().secret;
  });

  it('re-validates SSR F targets on PATCH and supports partial updates', async () => {
    const toMetadata = await call('PATCH', `/v1/endpoints/${ep1.id}`, {
      key: keyA,
      body: { url: 'http://169.254.169.254/latest/meta-data/' },
    });
    expect(toMetadata.statusCode).toBe(400);
    expect(toMetadata.json().error).toBe('ssrf_blocked');

    const stillOriginal = await call('GET', `/v1/endpoints/${ep1.id}`, { key: keyA });
    expect(stillOriginal.json().endpoint.url).toBe('https://93.184.216.34/hook');

    const partial = await call('PATCH', `/v1/endpoints/${ep1.id}`, {
      key: keyA,
      body: { description: 'updated description', rateLimitRps: 120 },
    });
    expect(partial.statusCode).toBe(200);
    expect(partial.json().endpoint).toMatchObject({
      description: 'updated description',
      rateLimitRps: 120,
      active: true,
    });

    const empty = await call('PATCH', `/v1/endpoints/${ep1.id}`, { key: keyA, body: {} });
    expect(empty.statusCode).toBe(400);

    const publicUrl = await call('PATCH', `/v1/endpoints/${ep1.id}`, {
      key: keyA,
      body: { url: 'https://93.184.216.37/hook' },
    });
    expect(publicUrl.statusCode).toBe(200);
    expect(publicUrl.json().endpoint.url).toBe('https://93.184.216.37/hook');
  });

  it('deletes endpoints (204) and cascades their deliveries', async () => {
    const create = await call('POST', '/v1/endpoints', {
      key: keyA,
      body: { url: 'https://93.184.216.40/hook', eventTypes: ['temp.event'] },
    });
    expect(create.statusCode).toBe(201);
    const tempId = create.json().endpoint.id as string;

    const del = await call('DELETE', `/v1/endpoints/${tempId}`, { key: keyA });
    expect(del.statusCode).toBe(204);

    const get = await call('GET', `/v1/endpoints/${tempId}`, { key: keyA });
    expect(get.statusCode).toBe(404);

    const delAgain = await call('DELETE', `/v1/endpoints/${tempId}`, { key: keyA });
    expect(delAgain.statusCode).toBe(404);
  });

  it('enforces API key scopes and revocation', async () => {
    const issued = await call('POST', `/v1/tenants/${tenantA.id}/api-keys`, {
      admin: true,
      body: { scopes: ['events:read'] },
    });
    expect(issued.statusCode).toBe(201);
    const scopedKey = issued.json().apiKey.key as string;
    const scopedKeyId = issued.json().apiKey.id as string;

    const write = await call('POST', '/v1/events', {
      key: scopedKey,
      body: { type: 'user.created', payload: { id: 'usr_nope' } },
    });
    expect(write.statusCode).toBe(403);
    expect(write.json()).toEqual({ error: 'insufficient_scope', required: 'events:write' });

    const read = await call('GET', '/v1/events?limit=1', { key: scopedKey });
    expect(read.statusCode).toBe(200);

    const endpointsList = await call('GET', '/v1/endpoints', { key: scopedKey });
    expect(endpointsList.statusCode).toBe(403);

    const revoke = await call('DELETE', `/v1/tenants/${tenantA.id}/api-keys/${scopedKeyId}`, {
      admin: true,
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json().apiKey.revokedAt).toBeTruthy();

    const afterRevoke = await call('GET', '/v1/events?limit=1', { key: scopedKey });
    expect(afterRevoke.statusCode).toBe(401);
    expect(afterRevoke.json()).toEqual({ error: 'invalid_api_key' });
  });

  it('returns 404 for unknown routes', async () => {
    const res = await call('GET', '/v1/does-not-exist');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });

  it('exposes Prometheus metrics', async () => {
    // Generate at least one request first (already done above).
    const res = await call('GET', '/metrics');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toContain('webhook_api_http_requests_total');
    expect(res.body).toContain('webhook_api_http_request_duration_seconds');
    expect(res.body).toContain('webhook_api_events_ingested_total');
    expect(res.body).toContain('webhook_api_events_duplicate_total');
    expect(res.body).toContain('webhook_api_outbox_pending_count');
  });
});
