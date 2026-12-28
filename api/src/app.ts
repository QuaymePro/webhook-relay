import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { ZodError } from 'zod';
import { AppError } from './lib/errors';
import { loggerOptions } from './lib/logger';
import { flattenIssues } from './lib/validation';
import deliveryRoutes from './modules/deliveries/routes';
import endpointRoutes from './modules/endpoints/routes';
import eventRoutes from './modules/events/routes';
import tenantRoutes from './modules/tenants/routes';
import healthPlugin from './plugins/health';
import metricsPlugin from './plugins/metrics';

export interface BuildAppOptions {
  /** Disable logging in tests with `false`. Defaults to structured Pino logs. */
  logger?: FastifyServerOptions['logger'];
  disableMetricsRefresh?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger === undefined ? (loggerOptions() as FastifyServerOptions['logger']) : options.logger,
    bodyLimit: 1024 * 1024, // 1 MiB event payload cap
    trustProxy: true,
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      reply.code(err.statusCode).send({
        error: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      });
      return;
    }
    if (err instanceof ZodError) {
      reply.code(400).send({
        error: 'validation_error',
        message: 'request validation failed',
        details: flattenIssues(err),
      });
      return;
    }
    const httpErr = err as { statusCode?: unknown; code?: unknown; message?: string };
    const statusCode = typeof httpErr.statusCode === 'number' ? httpErr.statusCode : 500;
    if (statusCode >= 400 && statusCode < 500) {
      reply.code(statusCode).send({
        error: typeof httpErr.code === 'string' ? httpErr.code : 'bad_request',
        message: httpErr.message ?? 'bad request',
      });
      return;
    }
    request.log.error({ err }, 'unhandled_error');
    reply.code(500).send({ error: 'internal_error', message: 'internal server error' });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({ error: 'not_found', message: `route ${request.method} ${request.url} not found` });
  });

  app.get('/', async () => ({
    name: 'webhook-relay-api',
    version: '1.0.0',
    description: 'Management plane for Webhook Relay (events, endpoints, deliveries)',
    health: '/v1/health',
    ready: '/v1/ready',
    metrics: '/metrics',
  }));

  await app.register(metricsPlugin);
  await app.register(healthPlugin);
  await app.register(tenantRoutes, { prefix: '/v1' });
  await app.register(endpointRoutes, { prefix: '/v1' });
  await app.register(eventRoutes, { prefix: '/v1' });
  await app.register(deliveryRoutes, { prefix: '/v1' });

  return app;
}
