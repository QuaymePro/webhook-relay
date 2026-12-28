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
  waitForEventDeliveries,
  waitForPathRequests,
} from './helpers.mjs';

// The e2e stack runs with ALLOW_PRIVATE_ENDPOINTS=true so the receiver on the
// Docker network is reachable. Metadata and link-local ranges must STILL be
// rejected at registration and at delivery time (defense in depth).

const ALWAYS_BLOCKED_URLS = [
  'http://169.254.169.254/latest/meta-data/',
  'http://169.254.170.2/v2/credentials',
  'http://100.100.100.200/latest/meta-data/',
  'http://[fe80::1]/hook',
  'http://[fd00:ec2::254]/latest/meta-data/',
];

describe('SSRF protection', () => {
  it('rejects metadata and link-local targets at endpoint registration', async () => {
    const { apiKey } = await setupTenant('ssrf-register');

    for (const url of ALWAYS_BLOCKED_URLS) {
      const res = await api('POST', '/v1/endpoints', {
        key: apiKey,
        body: { url, eventTypes: ['ssrf.test'] },
      });
      assert.equal(res.status, 400, `url=${url} -> ${res.status} ${res.text}`);
      assert.equal(res.json.error, 'ssrf_blocked', `url=${url}`);
    }

    for (const url of ['ftp://example.com/hook', 'file:///etc/passwd', 'http://user:pass@93.184.216.34/hook']) {
      const res = await api('POST', '/v1/endpoints', {
        key: apiKey,
        body: { url, eventTypes: ['ssrf.test'] },
      });
      assert.equal(res.status, 400, `url=${url} -> ${res.status} ${res.text}`);
      assert.equal(res.json.error, 'invalid_url', `url=${url}`);
    }

    // Nothing was persisted for the rejected registrations.
    const list = await api('GET', '/v1/endpoints', { key: apiKey });
    assert.equal(list.status, 200);
    assert.equal(list.json.endpoints.length, 0);
  });

  it('re-validates SSRF targets on PATCH and keeps the old URL intact', async () => {
    const { apiKey } = await setupTenant('ssrf-patch');
    const path = '/hook/ssrf-patch';
    const { endpoint } = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${path}`,
      eventTypes: ['ssrf.patch'],
    });

    for (const url of ALWAYS_BLOCKED_URLS) {
      const res = await api('PATCH', `/v1/endpoints/${endpoint.id}`, {
        key: apiKey,
        body: { url },
      });
      assert.equal(res.status, 400, `url=${url} -> ${res.status} ${res.text}`);
      assert.equal(res.json.error, 'ssrf_blocked', `url=${url}`);
    }

    const current = await api('GET', `/v1/endpoints/${endpoint.id}`, { key: apiKey });
    assert.equal(current.status, 200);
    assert.equal(current.json.endpoint.url, `${RECEIVER_URL}${path}`);
  });

  it('blocks a redirect from a customer endpoint to cloud metadata at delivery time', async () => {
    const { apiKey } = await setupTenant('ssrf-redirect');
    await receiverReset();
    const path = '/hook/ssrf-redirect';
    // The receiver is a legitimately registered target; it answers with a 302
    // to the AWS metadata service. The worker re-validates every redirect hop.
    await receiverConfigure({
      redirectTo: 'http://169.254.169.254/latest/meta-data/',
      redirectStatus: 302,
      failNext: 0,
      delayMs: 0,
    });

    const { endpoint } = await createEndpoint(apiKey, {
      url: `${RECEIVER_URL}${path}`,
      eventTypes: ['ssrf.redirect'],
    });

    const res = await ingestEvent(apiKey, { type: 'ssrf.redirect', payload: { probe: 1 } });
    assert.equal(res.status, 201, res.text);
    const eventId = res.json.event.id;

    // The redirect target is refused on every attempt; after the retry budget
    // the delivery is dead-lettered. The metadata endpoint is NEVER contacted.
    const deliveries = await waitForEventDeliveries(apiKey, eventId, 'dead', { timeout: 30_000 });
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].endpointId, endpoint.id);

    const detail = await getDelivery(apiKey, deliveries[0].id);
    assert.equal(detail.delivery.status, 'dead');
    assert.ok(
      /ssrf_blocked/.test(detail.delivery.lastError ?? ''),
      `expected ssrf_blocked in lastError, got: ${detail.delivery.lastError}`,
    );
    assert.equal(detail.attempts.length, 7);

    // Every attempt only ever hit the receiver (the 302 responder), never the
    // metadata host: the worker aborts when the redirect hop fails validation.
    const captured = await waitForPathRequests(path, 7);
    assert.equal(captured.length, 7);
    assert.ok(captured.every((r) => r.path === path));

    await sleep(1500);
    assert.equal((await requestsForPath(path)).length, 7, 'dead delivery must stop retrying');
  });
});
