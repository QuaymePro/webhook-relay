// Mock customer webhook receiver for end-to-end tests.
//
// Captures every webhook request (headers + exact raw body) so tests can verify
// HMAC signatures, then responds according to the currently configured behaviour.
//
// Control API (not captured):
//   POST /__reset            reset requests + behaviour to defaults
//   POST /__configure        merge { failNext, failStatus, status, delayMs, body, redirectTo, redirectStatus }
//   GET  /__requests         { count, requests: [{ id, method, path, headers, body, receivedAt }] }
//   GET  /__health           { ok: true }
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 4000);
const MAX_BODY_BYTES = 1024 * 1024;

function defaultState() {
  return {
    requests: [],
    // Next N webhook responses use failStatus, then responses go back to status.
    failNext: 0,
    failStatus: 500,
    status: 200,
    delayMs: 0,
    body: 'ok',
    // When set, webhook calls answer with redirectStatus + Location: redirectTo.
    redirectTo: '',
    redirectStatus: 302,
  };
}

let state = defaultState();

function publicConfig() {
  return {
    failNext: state.failNext,
    failStatus: state.failStatus,
    status: state.status,
    delayMs: state.delayMs,
    body: state.body,
    redirectTo: state.redirectTo,
    redirectStatus: state.redirectStatus,
    requestCount: state.requests.length,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://receiver.local');

    if (url.pathname === '/__health') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/__reset' && req.method === 'POST') {
      state = defaultState();
      sendJson(res, 200, { ok: true, ...publicConfig() });
      return;
    }
    if (url.pathname === '/__requests' && req.method === 'GET') {
      sendJson(res, 200, { count: state.requests.length, requests: state.requests });
      return;
    }
    if (url.pathname === '/__configure' && req.method === 'POST') {
      const raw = await readBody(req);
      let patch;
      try {
        patch = raw ? JSON.parse(raw) : {};
      } catch {
        sendJson(res, 400, { error: 'invalid_json' });
        return;
      }
      for (const key of ['failNext', 'failStatus', 'status', 'delayMs', 'redirectStatus']) {
        if (patch[key] !== undefined) {
          if (typeof patch[key] !== 'number' || !Number.isFinite(patch[key])) {
            sendJson(res, 400, { error: `invalid_${key}` });
            return;
          }
          state[key] = patch[key];
        }
      }
      for (const key of ['body', 'redirectTo']) {
        if (patch[key] !== undefined) {
          if (typeof patch[key] !== 'string') {
            sendJson(res, 400, { error: `invalid_${key}` });
            return;
          }
          state[key] = patch[key];
        }
      }
      sendJson(res, 200, { ok: true, ...publicConfig() });
      return;
    }

    // Everything else is a webhook delivery attempt: capture it.
    const rawBody = await readBody(req);
    const record = {
      id: randomUUID(),
      method: req.method ?? 'POST',
      path: url.pathname + url.search,
      headers: { ...req.headers },
      body: rawBody,
      receivedAt: new Date().toISOString(),
    };
    state.requests.push(record);
    console.log(`[receiver] captured ${record.method} ${record.path} (${Buffer.byteLength(rawBody)} bytes)`);

    if (state.delayMs > 0) await sleep(state.delayMs);

    if (state.redirectTo) {
      res.writeHead(state.redirectStatus, {
        location: state.redirectTo,
        'content-type': 'text/plain',
      });
      res.end('redirect');
      return;
    }

    let status = state.status;
    if (state.failNext > 0) {
      state.failNext -= 1;
      status = state.failStatus;
    }
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(status >= 200 && status < 300 ? state.body : `simulated-${status}`);
  } catch (err) {
    console.error('[receiver] error', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'receiver_error' });
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[receiver] listening on :${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
