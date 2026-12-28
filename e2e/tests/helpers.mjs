// Shared helpers for e2e tests (node:test + built-in fetch, no dependencies).
import assert from 'node:assert/strict';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const API_URL = (process.env.API_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
export const RECEIVER_URL = (process.env.RECEIVER_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
export const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'e2e_admin_token';

export async function api(method, path, { key, admin = false, body, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  if (admin) h['x-admin-token'] = ADMIN_TOKEN;
  const hasBody = body !== undefined;
  if (hasBody && !Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) {
    h['content-type'] = 'application/json';
  }
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: h,
    body: hasBody ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers };
}

export async function receiverReset() {
  const res = await fetch(`${RECEIVER_URL}/__reset`, { method: 'POST' });
  assert.equal(res.status, 200, 'receiver reset failed');
}

export async function receiverConfigure(config) {
  const res = await fetch(`${RECEIVER_URL}/__configure`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(config),
  });
  assert.equal(res.status, 200, `receiver configure failed: ${await res.text()}`);
  return res.json();
}

export async function receiverRequests() {
  const res = await fetch(`${RECEIVER_URL}/__requests`);
  assert.equal(res.status, 200, 'receiver requests failed');
  const json = await res.json();
  return json.requests;
}

export async function setupTenant(prefix = 'e2e') {
  const name = `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const tenantRes = await api('POST', '/v1/tenants', { admin: true, body: { name } });
  assert.equal(tenantRes.status, 201, `create tenant failed: ${tenantRes.text}`);
  const tenantId = tenantRes.json.tenant.id;

  const keyRes = await api('POST', `/v1/tenants/${tenantId}/api-keys`, {
    admin: true,
    body: { scopes: ['*'] },
  });
  assert.equal(keyRes.status, 201, `create api key failed: ${keyRes.text}`);
  return { tenantId, apiKey: keyRes.json.apiKey.key };
}

export async function createEndpoint(key, { url, eventTypes, active, description }) {
  const body = { url, eventTypes };
  if (active !== undefined) body.active = active;
  if (description !== undefined) body.description = description;
  const res = await api('POST', '/v1/endpoints', { key, body });
  assert.equal(res.status, 201, `create endpoint failed: ${res.text}`);
  return res.json; // { endpoint, secret }
}

export async function ingestEvent(key, { type, payload = {}, idempotencyKey }) {
  const headers = {};
  if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
  return api('POST', '/v1/events', { key, headers, body: { type, payload } });
}

export function uniqueKey(prefix = 'idem') {
  return `${prefix}-${randomUUID()}`;
}

export async function getEvent(key, eventId) {
  const res = await api('GET', `/v1/events/${eventId}`, { key });
  assert.equal(res.status, 200, `get event failed: ${res.text}`);
  return res.json; // { event, deliveries }
}

export async function getDelivery(key, deliveryId) {
  const res = await api('GET', `/v1/deliveries/${deliveryId}`, { key });
  assert.equal(res.status, 200, `get delivery failed: ${res.text}`);
  return res.json; // { delivery, attempts }
}

export async function waitFor(fn, { timeout = 30_000, interval = 100, label = 'condition' } = {}) {  const deadline = Date.now() + timeout;
  let lastError;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeout}ms waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ''}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

/**
 * Resets the receiver, ingests an event and waits until the receiver has
 * captured `count` requests. Returns { eventId, requests }.
 */
export async function ingestAndCapture(key, { type, payload = {}, idempotencyKey, count = 1, timeout = 30_000 } = {}) {
  await receiverReset();
  const res = await ingestEvent(key, { type, payload, idempotencyKey });
  assert.equal(res.status, 201, `ingest failed: ${res.text}`);
  assert.equal(res.json.duplicate, false);
  const eventId = res.json.event.id;
  const requests = await waitFor(
    async () => {
      const captured = await receiverRequests();
      return captured.length >= count ? captured : null;
    },
    { timeout, label: `${count} captured request(s) for ${type}` },
  );
  return { eventId, requests };
}

/**
 * Waits until the receiver has captured at least `count` requests for `path`
 * and returns ONLY those requests (ignores unrelated/late traffic).
 */
export async function waitForPathRequests(path, count = 1, { timeout = 30_000 } = {}) {
  await waitFor(
    async () => {
      const captured = await receiverRequests();
      return captured.filter((r) => r.path === path).length >= count ? true : null;
    },
    { timeout, label: `${count} captured request(s) for ${path}` },
  );
  const captured = await receiverRequests();
  return captured.filter((r) => r.path === path);
}

export async function requestsForPath(path) {
  const captured = await receiverRequests();
  return captured.filter((r) => r.path === path);
}

export async function waitForEventDeliveries(key, eventId, statuses, { timeout = 30_000 } = {}) {
  const wanted = new Set(Array.isArray(statuses) ? statuses : [statuses]);
  return waitFor(
    async () => {
      const { deliveries } = await getEvent(key, eventId);
      if (deliveries.length > 0 && deliveries.every((d) => wanted.has(d.status))) return deliveries;
      return null;
    },
    { timeout, label: `event ${eventId} deliveries in {${[...wanted].join(',')}}` },
  );
}

export async function waitForDeliveryStatus(key, deliveryId, statuses, { timeout = 30_000 } = {}) {
  const wanted = new Set(Array.isArray(statuses) ? statuses : [statuses]);
  return waitFor(
    async () => {
      const detail = await getDelivery(key, deliveryId);
      return wanted.has(detail.delivery.status) ? detail : null;
    },
    { timeout, label: `delivery ${deliveryId} status in {${[...wanted].join(',')}}` },
  );
}

/**
 * Verifies the webhook signature exactly as a customer would:
 *   expected = "v1=" + hex(HMAC-SHA256(secret, "<X-Webhook-Timestamp>.<raw body>"))
 */
export function verifySignature(secret, request, { toleranceSeconds = 300 } = {}) {
  const tsRaw = request.headers['x-webhook-timestamp'];
  assert.ok(typeof tsRaw === 'string' && /^\d+$/.test(tsRaw), 'missing/invalid X-Webhook-Timestamp');
  const ts = Number(tsRaw);
  if (toleranceSeconds !== null) {
    const skew = Math.abs(Math.floor(Date.now() / 1000) - ts);
    assert.ok(skew <= toleranceSeconds, `timestamp outside tolerance (${skew}s)`);
  }
  const expected = `v1=${createHmac('sha256', secret).update(`${tsRaw}.${request.body}`).digest('hex')}`;
  const obtained = request.headers['x-webhook-signature'];
  assert.ok(typeof obtained === 'string', 'missing X-Webhook-Signature');
  assert.equal(obtained.length, expected.length, 'signature length mismatch');
  assert.ok(timingSafeEqual(Buffer.from(expected), Buffer.from(obtained)), 'signature mismatch');
  return true;
}

export function signFor(secret, timestamp, body) {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}
