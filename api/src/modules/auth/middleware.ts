import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { env } from '../../config/env';
import { db } from '../../db/client';
import { apiKeys } from '../../db/schema';
import { hashApiKey } from './api-keys';

/**
 * Bearer API key -> tenant context. Keys are looked up by SHA-256 hash and then
 * compared in constant time (defense in depth).
 */
export async function authenticate(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    reply.code(401).send({ error: 'missing_api_key' });
    return;
  }
  const key = header.slice('Bearer '.length).trim();
  if (!key) {
    reply.code(401).send({ error: 'missing_api_key' });
    return;
  }

  const hash = hashApiKey(key);
  const [record] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt)))
    .limit(1);

  if (!record) {
    reply.code(401).send({ error: 'invalid_api_key' });
    return;
  }

  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(record.keyHash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    reply.code(401).send({ error: 'invalid_api_key' });
    return;
  }

  req.tenantId = record.tenantId;
  req.apiKeyId = record.id;
  req.apiKeyScopes = record.scopes;
}

/** Empty scopes or "*" mean full access. Otherwise the key must carry the scope. */
export function requireScope(scope: string) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const scopes = req.apiKeyScopes ?? [];
    if (scopes.length === 0 || scopes.includes('*') || scopes.includes(scope)) return;
    reply.code(403).send({ error: 'insufficient_scope', required: scope });
  };
}

export function tenantIdOf(req: FastifyRequest): string {
  if (!req.tenantId) {
    // authenticate always runs first; this is a programming-error guard.
    throw new Error('tenantId missing: authenticate preHandler was not executed');
  }
  return req.tenantId;
}

function safeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Admin routes (tenant + API key provisioning) are guarded by a static admin
 * token. Disabled entirely when ADMIN_TOKEN is unset.
 */
export async function adminOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!env.ADMIN_TOKEN) {
    reply.code(503).send({ error: 'admin_disabled', message: 'ADMIN_TOKEN is not configured' });
    return;
  }
  const provided = req.headers['x-admin-token'];
  if (typeof provided !== 'string' || !safeEqualString(provided, env.ADMIN_TOKEN)) {
    reply.code(401).send({ error: 'invalid_admin_token' });
    return;
  }
}

export const SCOPE = {
  eventsRead: 'events:read',
  eventsWrite: 'events:write',
  endpointsRead: 'endpoints:read',
  endpointsWrite: 'endpoints:write',
  deliveriesRead: 'deliveries:read',
  deliveriesWrite: 'deliveries:write',
} as const;
