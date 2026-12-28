// Host-run test: proves no data loss when Redis disappears mid-flight.
//
// Prerequisites:
//   docker compose -f e2e/docker-compose.e2e.yml up -d --build \
//     postgres redis api dispatcher worker receiver
//   (or simply run ./e2e/run-redis-failure.sh, which does this for you)
//
// This test uses the Docker CLI to stop/start the Redis container, so it runs
// on the host rather than inside the e2e-tests container.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  API_URL,
  api,
  createEndpoint,
  getEvent,
  ingestEvent,
  receiverRequests,
  receiverReset,
  requestsForPath,
  setupTenant,
  verifySignature,
  waitFor,
  waitForDeliveryStatus,
  waitForEventDeliveries,
  waitForPathRequests,
} from './tests/helpers.mjs';

const COMPOSE_FILE = process.env.COMPOSE_FILE ?? 'e2e/docker-compose.e2e.yml';
// The worker resolves endpoint URLs on the Docker network, while this test talks
// to the receiver through the published host port.
const WORKER_TARGET_BASE = process.env.WORKER_TARGET_BASE ?? 'http://receiver:4000';

function compose(...args) {
  return execFileSync('docker', ['compose', '-f', COMPOSE_FILE, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function readyState() {
  const res = await api('GET', '/v1/ready');
  return { status: res.status, checks: res.json?.checks ?? {} };
}

test('Redis outage: events survive in Postgres and deliver once Redis returns', async () => {
  // 0. Sanity: stack is up and ready.
  const initial = await waitFor(
    async () => {
      const r = await readyState();
      return r.status === 200 && r.checks.redis === 'ok' && r.checks.postgres === 'ok' ? r : null;
    },
    { timeout: 15_000, label: 'initial /v1/ready (postgres + redis ok)' },
  );
  assert.equal(initial.status, 200);

  const { apiKey } = await setupTenant('redis-outage');
  const path = '/hook/redis-outage';
  const payload = { id: 'inv_during_outage', amount: 9001 };
  await receiverReset();
  const { endpoint, secret } = await createEndpoint(apiKey, {
    url: `${WORKER_TARGET_BASE}${path}`,
    eventTypes: ['redis.outage'],
  });
  assert.equal(endpoint.active, true);

  let eventId;
  let redisStopped = false;
  try {
    // 1. Take Redis down.
    compose('stop', 'redis');
    redisStopped = true;
    await waitFor(
      async () => {
        const r = await readyState();
        return r.checks.redis === 'unavailable' ? r : null;
      },
      { timeout: 15_000, label: '/v1/ready reports redis unavailable' },
    );

    // 2. Ingest while Redis is down: the API only writes Postgres, so this succeeds.
    const res = await ingestEvent(apiKey, { type: 'redis.outage', payload });
    assert.equal(res.status, 201, res.text);
    eventId = res.json.event.id;

    // 3. The dispatcher cannot enqueue (Redis is down). It releases its leases
    //    every tick and keeps the deliveries pending/failed. No request is lost:
    //    nothing is delivered while Redis is down, and nothing is marked failed
    //    permanently either.
    await sleep(4000);
    assert.equal(
      (await receiverRequests()).filter((r) => r.path === path).length,
      0,
      'no deliveries should reach the receiver while Redis is down',
    );
    const duringOutage = await getEvent(apiKey, eventId);
    assert.equal(duringOutage.deliveries.length, 1);
    assert.ok(
      ['pending', 'failed', 'in_flight'].includes(duringOutage.deliveries[0].status),
      `delivery must not be terminal during outage, got ${duringOutage.deliveries[0].status}`,
    );
  } finally {
    // 4. Always bring Redis back, even if assertions above failed.
    if (redisStopped) compose('start', 'redis');
  }

  // 5. Once Redis is back, the dispatcher's next tick re-enqueues from Postgres
  //    and the worker delivers. No manual intervention, no data loss.
  await waitFor(
    async () => {
      const r = await readyState();
      return r.status === 200 && r.checks.redis === 'ok' ? r : null;
    },
    { timeout: 30_000, label: '/v1/ready redis ok after restart' },
  );

  const captured = await waitForPathRequests(path, 1, { timeout: 30_000 });
  assert.ok(captured.length >= 1, 'delivery must happen after Redis recovers');
  assert.equal(verifySignature(secret, captured[0]), true);
  assert.deepEqual(JSON.parse(captured[0].body), payload);

  const deliveries = await waitForEventDeliveries(apiKey, eventId, 'succeeded', { timeout: 30_000 });
  assert.equal(deliveries.length, 1);
  const detail = await waitForDeliveryStatus(apiKey, deliveries[0].id, 'succeeded', {
    timeout: 30_000,
  });
  assert.ok(detail.delivery.attemptCount >= 1);
  assert.equal(detail.delivery.lastStatusCode, 200);

  // The Postgres lease guarantees at-least-once. With a 20s lease and a short
  // outage here we expect exactly one HTTP request; allow >=1 and log duplicates.
  await sleep(1000);
  const finalRequests = await requestsForPath(path);
  assert.ok(finalRequests.length >= 1);
  console.log(
    JSON.stringify({
      event: 'redis_outage_recovery',
      event_id: eventId,
      http_requests_after_recovery: finalRequests.length,
      attempt_count: detail.delivery.attemptCount,
    }),
  );
});
