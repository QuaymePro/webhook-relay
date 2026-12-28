// k6 ingest load test.
//
// Usage:
//   API_KEY=$(... printed by `npm --prefix api run seed`) \
//     k6 run -e API_KEY="$API_KEY" loadtest/k6/ingest.js
//
// Optional env:
//   BASE_URL=http://localhost:3000
//
// Requires the full stack running (`docker compose up -d --build`) and an API
// key from `npm --prefix api run seed`. Events of type `load.test` fan out to
// any seeded endpoint subscribed to that type, exercising the whole pipeline:
// API -> Postgres (event + outbox + deliveries) -> dispatcher -> Redis Streams
// -> worker pool -> customer endpoint.
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';

export const options = {
  stages: [
    { duration: '30s', target: 100 },
    { duration: '2m', target: 500 },
    { duration: '30s', target: 0 },
  ],
  thresholds: {
    // Ingest is a single Postgres transaction; p99 under 100ms is the SLO.
    http_req_duration: ['p(99)<100'],
    http_req_failed: ['rate<0.001'],
    checks: ['rate>0.999'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const res = http.post(
    `${BASE_URL}/v1/events`,
    JSON.stringify({
      type: 'load.test',
      payload: { n: __ITER, vu: __VU, sentAt: Date.now() },
    }),
    {
      headers: {
        Authorization: `Bearer ${__ENV.API_KEY}`,
        'Content-Type': 'application/json',
        // Unique per iteration: each request must create a new event (201).
        'Idempotency-Key': `k-${__VU}-${__ITER}`,
      },
      tags: { name: 'POST /v1/events' },
    },
  );

  check(res, {
    'status is 201': (r) => r.status === 201,
    'returns event id': (r) => {
      try {
        const body = r.json();
        return Boolean(body && body.event && body.event.id);
      } catch (_e) {
        return false;
      }
    },
  });
}
