import fp from 'fastify-plugin';
import Redis from 'ioredis';
import type { FastifyInstance } from 'fastify';
import { env } from '../config/env';
import { pool } from '../db/client';

async function healthPlugin(app: FastifyInstance): Promise<void> {
  const redis = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 1_000,
    commandTimeout: 1_500,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 200, 2_000),
  });
  // Readiness surfaces failures; swallow the error event so ioredis does not
  // emit an unhandled 'error'.
  redis.on('error', () => undefined);

  app.get('/v1/health', async () => ({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
  }));

  app.get('/v1/ready', async (_request, reply) => {
    const checks: Record<string, 'ok' | 'unavailable'> = {};

    try {
      await pool.query('SELECT 1');
      checks.postgres = 'ok';
    } catch {
      checks.postgres = 'unavailable';
    }

    try {
      const pong = await redis.ping();
      checks.redis = pong === 'PONG' ? 'ok' : 'unavailable';
    } catch {
      checks.redis = 'unavailable';
    }

    const ready = Object.values(checks).every((v) => v === 'ok');
    return reply.code(ready ? 200 : 503).send({
      status: ready ? 'ready' : 'not_ready',
      checks,
    });
  });

  app.addHook('onClose', async () => {
    redis.disconnect();
  });
}

export default fp(healthPlugin, { name: 'health', fastify: '5.x' });
