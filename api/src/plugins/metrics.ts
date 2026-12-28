import fp from 'fastify-plugin';
import * as client from 'prom-client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const httpRequestsTotal = new client.Counter({
  name: 'webhook_api_http_requests_total',
  help: 'Total HTTP requests handled by the management API',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});

export const httpRequestDuration = new client.Histogram({
  name: 'webhook_api_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const eventsIngestedTotal = new client.Counter({
  name: 'webhook_api_events_ingested_total',
  help: 'Events accepted (non-duplicate) through POST /v1/events',
  labelNames: ['tenant_id', 'event_type'],
  registers: [registry],
});

export const eventsDuplicateTotal = new client.Counter({
  name: 'webhook_api_events_duplicate_total',
  help: 'Events deduplicated via Idempotency-Key',
  labelNames: ['tenant_id'],
  registers: [registry],
});

export const outboxPendingCount = new client.Gauge({
  name: 'webhook_api_outbox_pending_count',
  help: 'Outbox rows waiting to be dispatched',
  registers: [registry],
});

const startTimes = new WeakMap<FastifyRequest, bigint>();

const OUTBOX_REFRESH_MS = 5_000;

async function metricsPlugin(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request) => {
    startTimes.set(request, process.hrtime.bigint());
  });

  app.addHook('onResponse', async (request, reply) => {
    // Use the route pattern (e.g. /v1/events/:id) to keep label cardinality bounded.
    const route = request.routeOptions?.url ?? 'unmatched';
    const method = request.method;
    httpRequestsTotal.inc({ method, route, status: String(reply.statusCode) });
    const start = startTimes.get(request);
    if (start !== undefined) {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      httpRequestDuration.observe({ method, route }, seconds);
    }
  });

  app.get('/metrics', async (_request, reply) => {
    reply.header('Content-Type', registry.contentType);
    return registry.metrics();
  });

  const refresh = async (): Promise<void> => {
    try {
      const result = await db.execute(
        sql`SELECT count(*)::int AS count FROM outbox WHERE status = 'pending'`,
      );
      const row = (result.rows as Array<{ count?: number }>)[0];
      outboxPendingCount.set(Number(row?.count ?? 0));
    } catch {
      // DB outage is surfaced by /v1/ready; metrics collection must not crash.
    }
  };

  const timer = setInterval(() => void refresh(), OUTBOX_REFRESH_MS);
  timer.unref();
  void refresh();

  app.addHook('onClose', async () => {
    clearInterval(timer);
  });
}

export default fp(metricsPlugin, { name: 'metrics', fastify: '5.x' });
