import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  RECEIVER_URL,
  createEndpoint,
  getDelivery,
  ingestEvent,
  receiverConfigure,
  receiverReset,
  requestsForPath,
  setupTenant,
  verifySignature,
  waitForDeliveryStatus,
  waitForEventDeliveries,
  waitForPathRequests,
} from './helpers.mjs';

// e2e compose config: RETRY_SCHEDULE="500ms,1s,1s,2s,2s,4s", DELIVERY_MAX_ATTEMPTS=7
// => dead-letter after 7 attempts (~10.5s nominal, with +/-20% jitter per step).

describe('retry and dead-letter behaviour', () => {
  it('retries a 500 with jittered backoff and succeeds on attempt 3', async () => {
    const { apiKey } = await setupTenant('retry-ok');
    await receiverReset();
    const path = '/hook/retry-ok';
    await receiverConfigure({ failNext: 2, failStatus: 500, status: 200, body: 'ok-after-retry' });
    const { secret } = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${path}`,
      eventTypes: ['retry.ok'],
    });

    const res = await ingestEvent(apiKey, { type: 'retry.ok', payload: { attemptTest: true } });
    assert.equal(res.status, 201, res.text);
    const eventId = res.json.event.id;

    const deliveries = await waitForEventDeliveries(apiKey, eventId, 'succeeded', { timeout: 20_000 });
    assert.equal(deliveries.length, 1);
    const deliveryId = deliveries[0].id;

    const detail = await waitForDeliveryStatus(apiKey, deliveryId, 'succeeded');
    assert.equal(detail.delivery.attemptCount, 3);
    assert.equal(detail.delivery.lastStatusCode, 200);
    assert.equal(detail.delivery.lastError, null);
    assert.ok(detail.delivery.completedAt);
    assert.equal(detail.attempts.length, 3);
    assert.deepEqual(
      detail.attempts.map((a) => a.attemptNumber),
      [1, 2, 3],
    );
    assert.deepEqual(
      detail.attempts.map((a) => a.responseStatus),
      [500, 500, 200],
    );
    assert.equal(detail.attempts[0].error, 'http_500');
    assert.equal(detail.attempts[1].error, 'http_500');
    assert.equal(detail.attempts[2].error, null);
    assert.equal(detail.attempts[0].responseBody, 'simulated-500');
    assert.equal(detail.attempts[2].responseBody, 'ok-after-retry');

    const captured = await waitForPathRequests(path, 3);
    assert.equal(captured.length, 3);
    // Stable delivery identity across retries + valid signatures every time.
    for (const req of captured) {
      assert.equal(req.headers['x-webhook-id'], deliveryId);
      assert.equal(verifySignature(secret, req), true);
      assert.deepEqual(JSON.parse(req.body), { attemptTest: true });
    }
    // Backoff really happened (500ms*0.8 + 1000ms*0.8 = 1.2s minimum).
    const elapsed =
      new Date(captured[2].receivedAt).getTime() - new Date(captured[0].receivedAt).getTime();
    assert.ok(elapsed >= 700, `expected backoff between attempts, got ${elapsed}ms`);

    await sleep(1500);
    assert.equal((await requestsForPath(path)).length, 3, 'no attempts after success');
    assert.equal((await getDelivery(apiKey, deliveryId)).delivery.status, 'succeeded');
  });

  it('retries 429 Too Many Requests and succeeds on the next attempt', async () => {
    const { apiKey } = await setupTenant('retry-429');
    await receiverReset();
    const path = '/hook/retry-429';
    await receiverConfigure({ failNext: 1, failStatus: 429, status: 200 });
    await createEndpoint(apiKey, { url: `${RECEIVER_URL}${path}`, eventTypes: ['retry.429'] });

    const res = await ingestEvent(apiKey, { type: 'retry.429', payload: {} });
    assert.equal(res.status, 201, res.text);

    const deliveries = await waitForEventDeliveries(apiKey, res.json.event.id, 'succeeded', {
      timeout: 15_000,
    });
    const detail = await waitForDeliveryStatus(apiKey, deliveries[0].id, 'succeeded');
    assert.equal(detail.delivery.attemptCount, 2);
    assert.deepEqual(
      detail.attempts.map((a) => a.responseStatus),
      [429, 200],
    );
  });

  it('dead-letters a poison event after exhausting all 7 attempts', async () => {
    const { apiKey } = await setupTenant('retry-poison');
    await receiverReset();
    const path = '/hook/retry-poison';
    await receiverConfigure({ failNext: 1000, failStatus: 503, status: 200 });
    const { secret } = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${path}`,
      eventTypes: ['retry.poison'],
    });

    const res = await ingestEvent(apiKey, { type: 'retry.poison', payload: { poison: true } });
    assert.equal(res.status, 201, res.text);

    const deliveries = await waitForEventDeliveries(apiKey, res.json.event.id, 'dead', {
      timeout: 30_000,
    });
    assert.equal(deliveries.length, 1);
    const deliveryId = deliveries[0].id;

    const detail = await getDelivery(apiKey, deliveryId);
    assert.equal(detail.delivery.status, 'dead');
    assert.equal(detail.delivery.attemptCount, 7);
    assert.equal(detail.delivery.lastStatusCode, 503);
    assert.equal(detail.delivery.lastError, 'http_503');
    assert.ok(detail.delivery.completedAt, 'dead deliveries are stamped with completedAt for DLQ queries');
    assert.equal(detail.attempts.length, 7);
    assert.deepEqual(
      detail.attempts.map((a) => a.attemptNumber),
      [1, 2, 3, 4, 5, 6, 7],
    );
    assert.ok(detail.attempts.every((a) => a.responseStatus === 503 && a.error === 'http_503'));

    const captured = await waitForPathRequests(path, 7);
    assert.equal(captured.length, 7);
    for (const req of captured) {
      assert.equal(req.headers['x-webhook-id'], deliveryId);
      assert.equal(verifySignature(secret, req), true);
    }

    // Dead means dead: no further attempts are made.
    await sleep(2000);
    assert.equal((await requestsForPath(path)).length, 7, 'no attempts after dead-lettering');
    assert.equal((await getDelivery(apiKey, deliveryId)).delivery.status, 'dead');
  });

  it('does not retry terminal 4xx responses (except 408/429)', async () => {
    const { apiKey } = await setupTenant('retry-terminal');
    await receiverReset();
    const path = '/hook/retry-terminal';
    await receiverConfigure({ failNext: 1000, failStatus: 400, status: 200 });
    await createEndpoint(apiKey, { url: `${RECEIVER_URL}${path}`, eventTypes: ['retry.terminal'] });

    const res = await ingestEvent(apiKey, { type: 'retry.terminal', payload: {} });
    assert.equal(res.status, 201, res.text);

    const deliveries = await waitForEventDeliveries(apiKey, res.json.event.id, 'dead', {
      timeout: 10_000,
    });
    const detail = await getDelivery(apiKey, deliveries[0].id);
    assert.equal(detail.delivery.status, 'dead');
    assert.equal(detail.delivery.attemptCount, 1, '4xx must not burn retries');
    assert.equal(detail.delivery.lastStatusCode, 400);
    assert.equal(detail.delivery.lastError, 'http_400');
    assert.equal(detail.attempts.length, 1);
    assert.equal(detail.attempts[0].error, 'http_400');
    assert.equal(detail.attempts[0].responseStatus, 400);

    await sleep(1500);
    assert.equal((await requestsForPath(path)).length, 1, 'terminal 4xx is attempted once');
  });
});
