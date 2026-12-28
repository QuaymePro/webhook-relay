import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  RECEIVER_URL,
  api,
  createEndpoint,
  getDelivery,
  ingestEvent,
  receiverConfigure,
  receiverReset,
  requestsForPath,
  setupTenant,
  signFor,
  verifySignature,
  waitFor,
  waitForDeliveryStatus,
  waitForEventDeliveries,
  waitForPathRequests,
} from './helpers.mjs';

describe('webhook delivery end-to-end', () => {
  it('delivers a signed event exactly once and records the attempt', async () => {
    const { apiKey } = await setupTenant('delivery-basic');
    await receiverReset();
    const path = '/hook/delivery-basic';
    const payload = { id: 'inv_1', amount: 4200, currency: 'USD' };
    const { endpoint, secret } = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${path}`,
      eventTypes: ['invoice.paid'],
      description: 'basic delivery e2e',
    });

    const res = await ingestEvent(apiKey, { type: 'invoice.paid', payload });
    assert.equal(res.status, 201, res.text);
    const eventId = res.json.event.id;

    const deliveries = await waitForEventDeliveries(apiKey, eventId, 'succeeded');
    assert.equal(deliveries.length, 1);
    const delivery = deliveries[0];
    assert.equal(delivery.endpointId, endpoint.id);
    assert.equal(delivery.attemptCount, 1);
    assert.equal(delivery.lastStatusCode, 200);
    assert.equal(delivery.lastError, null);
    assert.ok(delivery.completedAt, 'completedAt should be set');

    const captured = await waitForPathRequests(path, 1);
    assert.equal(captured.length, 1, 'must be delivered exactly once');
    const req = captured[0];

    // --- Request shape -----------------------------------------------------
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.headers['user-agent'], 'WebhookRelay/1.0');
    assert.equal(req.headers['x-webhook-id'], delivery.id, 'X-Webhook-Id is the stable delivery id');
    assert.match(req.headers['x-webhook-timestamp'], /^\d+$/);
    assert.match(req.headers['x-webhook-signature'], /^v1=[0-9a-f]{64}$/);
    assert.equal(req.headers['x-webhook-signature-previous'], undefined);

    const ts = Number(req.headers['x-webhook-timestamp']);
    assert.ok(Math.abs(Math.floor(Date.now() / 1000) - ts) <= 60, 'timestamp should be current');

    // Body is the raw JSON payload (not an envelope), exactly as stored.
    assert.deepEqual(JSON.parse(req.body), payload);

    // Customer-side verification: HMAC-SHA256 over "<timestamp>.<raw body>".
    assert.equal(verifySignature(secret, req), true);
    assert.equal(req.headers['x-webhook-signature'], signFor(secret, ts, req.body));

    // --- Attempt audit record ---------------------------------------------
    const detail = await getDelivery(apiKey, delivery.id);
    assert.equal(detail.delivery.status, 'succeeded');
    assert.equal(detail.attempts.length, 1);
    const attempt = detail.attempts[0];
    assert.equal(attempt.attemptNumber, 1);
    assert.equal(attempt.responseStatus, 200);
    assert.equal(attempt.responseBody, 'ok');
    assert.equal(attempt.error, null);
    assert.ok(attempt.durationMs >= 0);
    assert.equal(attempt.requestHeaders['X-Webhook-Signature'], req.headers['x-webhook-signature']);
    assert.equal(attempt.requestHeaders['X-Webhook-Id'], delivery.id);

    // --- Replay: same delivery id, new attempt, same stable X-Webhook-Id ---
    const replay = await api('POST', `/v1/deliveries/${delivery.id}/replay`, { key: apiKey });
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.replayed, true);
    assert.equal(replay.json.delivery.status, 'pending');

    const capturedAfterReplay = await waitForPathRequests(path, 2);
    assert.equal(capturedAfterReplay.length, 2);
    const second = capturedAfterReplay[1];
    assert.equal(second.headers['x-webhook-id'], delivery.id, 'X-Webhook-Id must be stable across retries/replays');
    assert.equal(verifySignature(secret, second), true);
    assert.deepEqual(JSON.parse(second.body), payload);

    // Wait until the second attempt is persisted, then assert nothing extra was sent.
    const afterReplay = await waitFor(
      async () => {
        const d = await getDelivery(apiKey, delivery.id);
        return d.delivery.status === 'succeeded' && d.attempts.length >= 2 ? d : null;
      },
      { label: 'replayed delivery succeeded with 2 recorded attempts' },
    );
    assert.equal(afterReplay.delivery.status, 'succeeded');
    assert.equal(afterReplay.attempts.length, 2);
    assert.equal(afterReplay.attempts[1].responseStatus, 200);

    await sleep(700);
    assert.equal((await requestsForPath(path)).length, 2, 'no extra deliveries after replay');
  });

  it('fans out only to active endpoints whose eventTypes include the event type', async () => {
    const { apiKey } = await setupTenant('delivery-fanout');
    await receiverReset();
    const matchPath = '/hook/fanout-match';
    const otherTypePath = '/hook/fanout-other-type';
    const inactivePath = '/hook/fanout-inactive';
    const unrelatedPath = '/hook/fanout-unrelated-type';

    const matching = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${matchPath}`,
      eventTypes: ['fanout.event'],
    });
    await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${otherTypePath}`,
      eventTypes: ['different.event'],
    });
    await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${inactivePath}`,
      eventTypes: ['fanout.event'],
      active: false,
    });
    await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${unrelatedPath}`,
      eventTypes: ['something.else'],
    });

    const res = await ingestEvent(apiKey, { type: 'fanout.event', payload: { n: 1 } });
    assert.equal(res.status, 201, res.text);
    const eventId = res.json.event.id;

    const deliveries = await waitForEventDeliveries(apiKey, eventId, 'succeeded');
    assert.equal(deliveries.length, 1, 'only matching active endpoints get a delivery row');
    assert.equal(deliveries[0].endpointId, matching.endpoint.id);

    const captured = await waitForPathRequests(matchPath, 1);
    assert.equal(captured[0].headers['x-webhook-id'], deliveries[0].id);
    assert.equal(verifySignature(matching.secret, captured[0]), true);

    await sleep(1000);
    assert.equal((await requestsForPath(matchPath)).length, 1);
    assert.equal((await requestsForPath(otherTypePath)).length, 0);
    assert.equal((await requestsForPath(inactivePath)).length, 0);
    assert.equal((await requestsForPath(unrelatedPath)).length, 0);
  });

  it('rotates signing secrets and dual-signs during the grace window', async () => {
    const { apiKey } = await setupTenant('delivery-rotate');
    await receiverReset();
    const path = '/hook/rotation';
    const { endpoint, secret: oldSecret } = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${path}`,
      eventTypes: ['rotation.event'],
    });

    // --- Rotation with a 1h grace window -----------------------------------
    const rotate = await api('POST', `/v1/endpoints/${endpoint.id}/rotate-secret`, {
      key: apiKey,
      body: { gracePeriodSeconds: 3600 },
    });
    assert.equal(rotate.status, 200, rotate.text);
    const newSecret = rotate.json.secret;
    assert.notEqual(newSecret, oldSecret);
    assert.match(newSecret, /^whsec_[0-9a-f]{64}$/);
    assert.ok(rotate.json.previousSecretExpiresAt, 'grace deadline should be present');

    const first = await ingestEvent(apiKey, { type: 'rotation.event', payload: { step: 1 } });
    assert.equal(first.status, 201, first.text);
    await waitForEventDeliveries(apiKey, first.json.event.id, 'succeeded');

    const captured1 = await waitForPathRequests(path, 1);
    const req1 = captured1[0];
    // New secret signs the primary header...
    assert.equal(verifySignature(newSecret, req1), true);
    // ...and the previous secret is dual-signed so customers can roll over.
    assert.equal(
      req1.headers['x-webhook-signature-previous'],
      signFor(oldSecret, req1.headers['x-webhook-timestamp'], req1.body),
    );
    // The old secret is NOT valid for the primary header anymore.
    assert.throws(() => verifySignature(oldSecret, req1));

    // --- Rotation without grace: previous secret is cleared immediately -----
    const cutover = await api('POST', `/v1/endpoints/${endpoint.id}/rotate-secret`, {
      key: apiKey,
      body: { gracePeriodSeconds: 0 },
    });
    assert.equal(cutover.status, 200, cutover.text);
    assert.equal(cutover.json.previousSecretExpiresAt, null);
    const newestSecret = cutover.json.secret;
    assert.notEqual(newestSecret, newSecret);

    const second = await ingestEvent(apiKey, { type: 'rotation.event', payload: { step: 2 } });
    assert.equal(second.status, 201, second.text);
    await waitForEventDeliveries(apiKey, second.json.event.id, 'succeeded');

    const captured2 = await waitForPathRequests(path, 2);
    const req2 = captured2[1];
    assert.equal(verifySignature(newestSecret, req2), true);
    assert.equal(req2.headers['x-webhook-signature-previous'], undefined);
    assert.throws(() => verifySignature(newSecret, req2));
  });

  it('retries a failed delivery via the API surface of the same delivery id', async () => {
    // Guard against regressions in the delivery lifecycle state machine:
    // pending -> in_flight -> failed -> (retry) -> succeeded is observable via GET.
    const { apiKey } = await setupTenant('delivery-lifecycle');
    await receiverReset();
    const path = '/hook/lifecycle';
    await receiverConfigure({ failNext: 1, failStatus: 503, status: 200 });
    const { secret } = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${path}`,
      eventTypes: ['lifecycle.event'],
    });

    const res = await ingestEvent(apiKey, { type: 'lifecycle.event', payload: { ok: true } });
    assert.equal(res.status, 201, res.text);
    const eventId = res.json.event.id;

    const deliveries = await waitForEventDeliveries(apiKey, eventId, 'succeeded');
    const detail = await waitForDeliveryStatus(apiKey, deliveries[0].id, 'succeeded');
    assert.equal(detail.delivery.attemptCount, 2);
    assert.deepEqual(
      detail.attempts.map((a) => a.responseStatus),
      [503, 200],
    );

    const captured = await waitForPathRequests(path, 2);
    assert.equal(captured.length, 2);
    assert.equal(verifySignature(secret, captured[0]), true);
    assert.equal(verifySignature(secret, captured[1]), true);
    assert.equal(captured[0].headers['x-webhook-id'], detail.delivery.id);
    assert.equal(captured[1].headers['x-webhook-id'], detail.delivery.id);
  });
});
