import { env } from '../config/env';

/**
 * Structured logging config handed to Fastify (which uses Pino internally).
 * Authorization and admin tokens are redacted; secrets never reach logs.
 */
export function loggerOptions(enabled = true): false | Record<string, unknown> {
  if (!enabled) return false;
  return {
    level: env.LOG_LEVEL,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-admin-token"]',
        'headers.authorization',
        'headers["x-admin-token"]',
      ],
      censor: '[redacted]',
    },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
  };
}
