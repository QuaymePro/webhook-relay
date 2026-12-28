import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  RECEIVER_URL,
  createEndpoint,
  getEvent,
  ingestEvent,
  receiverReset,
  requestsForPath,
  setupTenant,
  uniqueKey,
  waitForEventDeliveries,
  waitForPathRequests,
} from './helpers.mjs';

describe('idempotent event ingestion', () => {
  it('deduplicates retried ingestion with the same Idempotency-Key and delivers once', async () => {
    const { apiKey } = await setupTenant('idem-dedupe');
    await receiverReset();
    const path = '/hook/idem-dedupe';
    await createEndpoint(apiKey, { url: `${RECEIVER_URL}${path}`, eventTypes: ['idem.event'] });
    const idemKey = uniqueKey('idem-dedupe');

    const payload = { id: 'inv_77', amount: 1500 };
    const first = await ingestEvent(apiKey, {
      type: 'idem.event',
      payload,
      idempotencyKey: idemKey,
    });
    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.duplicate, false);
    const eventId = first.json.event.id;

    // Client retry with the exact same key -> original event, 200, duplicate=true.
    const retry = await ingestEvent(apiKey, {
      type: 'idem.event',
      payload,
      idempotencyKey: idemKey,
    });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.duplicate, true);
    assert.equal(retry.json.event.id, eventId);

    // A different payload under the same key is still the SAME event (first write wins).
    const conflicting = await ingestEvent(apiKey, {
      type: 'idem.event',
      payload: { id: 'inv_OTHER', amount: 999999 },
      idempotencyKey: idemKey,
    });
    assert.equal(conflicting.status, 200, conflicting.text);
    assert.equal(conflicting.json.duplicate, true);
    assert.equal(conflicting.json.event.id, eventId);

    const deliveries = await waitForEventDeliveries(apiKey, eventId, 'succeeded');
    assert.equal(deliveries.length, 1);

    const captured = await waitForPathRequests(path, 1);
    assert.equal(captured.length, 1, 'client retries must not produce extra deliveries');
    assert.deepEqual(JSON.parse(captured[0].body), payload);
    assert.equal(captured[0].headers['x-webhook-id'], deliveries[0].id);

    await sleep(800);
    assert.equal((await requestsForPath(path)).length, 1);
    assert.equal((await getEvent(apiKey, eventId)).deliveries.length, 1);
  });

  it('treats requests without an Idempotency-Key as distinct events', async () => {
    const { apiKey } = await setupTenant('idem-nokey');
    await receiverReset();
    const path = '/hook/idem-nokey';
    await createEndpoint(apiKey, { url: `${RECEIVER_URL}${path}`, eventTypes: ['idem.nokey'] });

    const a = await ingestEvent(apiKey, { type: 'idem.nokey', payload: { n: 1 } });
    const b = await ingestEvent(apiKey, { type: 'idem.nokey', payload: { n: 1 } });
    assert.equal(a.status, 201, a.text);
    assert.equal(b.status, 201, b.text);
    assert.equal(a.json.duplicate, false);
    assert.equal(b.json.duplicate, false);
    assert.notEqual(a.json.event.id, b.json.event.id);

    const captured = await waitForPathRequests(path, 2);
    assert.equal(captured.length, 2);
    assert.notEqual(
      captured[0].headers['x-webhook-id'],
      captured[1].headers['x-webhook-id'],
      'distinct deliveries must have distinct X-Webhook-Id values',
    );

    await waitForEventDeliveries(apiKey, a.json.event.id, 'succeeded');
    await waitForEventDeliveries(apiKey, b.json.event.id, 'succeeded');
    await sleep(600);
    assert.equal((await requestsForPath(path)).length, 2);
  });

  it('scopes idempotency keys per tenant', async () => {
    const tenantA = await setupTenant('idem-tenant-a');
    const tenantB = await setupTenant('idem-tenant-b');
    await receiverReset();
    const path = '/hook/idem-tenant-scope';
    await createEndpoint(tenantA.apiKey, { url: `${RECEIVER_URL}${path}`, eventTypes: ['idem.scope'] });

    const sharedKey = uniqueKey('shared');
    const a = await ingestEvent(tenantA.apiKey, {
      type: 'idem.scope',
      payload: { from: 'A' },
      idempotencyKey: sharedKey,
    });
    assert.equal(a.status, 201, a.text);
    assert.equal(a.json.duplicate, false);

    // Tenant B may reuse the same key: uniqueness is (tenant_id, idempotency_key).
    const b = await ingestEvent(tenantB.apiKey, {
      type: 'idem.scope',
      payload: { from: 'B' },
      idempotencyKey: sharedKey,
    });
    assert.equal(b.status, 201, b.text);
    assert.equal(b.json.duplicate, false);
    assert.notEqual(b.json.event.id, a.json.event.id);

    const bAgain = await ingestEvent(tenantB.apiKey, {
      type: 'idem.scope',
      payload: { from: 'B' },
      idempotencyKey: sharedKey,
    });
    assert.equal(bAgain.status, 200, bAgain.text);
    assert.equal(bAgain.json.duplicate, true);
    assert.equal(bAgain.json.event.id, b.json.event.id);

    // Only tenant A has an endpoint matching this event type -> exactly one delivery.
    const captured = await waitForPathRequests(path, 1);
    assert.equal(captured.length, 1);
    assert.deepEqual(JSON.parse(captured[0].body), { from: 'A' });
    await waitForEventDeliveries(tenantA.apiKey, a.json.event.id, 'succeeded');
    const bEvent = await getEvent(tenantB.apiKey, b.json.event.id);
    assert.equal(bEvent.deliveries.length, 0);

    await sleep(600);
    assert.equal((await requestsForPath(path)).length, 1);
  });

  it('rejects an overlong Idempotency-Key with 400', async () => {
    const { apiKey } = await setupTenant('idem-long');
    const res = await ingestEvent(apiKey, {
      type: 'idem.long',
      payload: {},
      idempotencyKey: 'k'.repeat(201),
    });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.error, 'invalid_idempotency_key');
  });
});
