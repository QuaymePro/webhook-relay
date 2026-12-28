import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../../lib/validation';
import { adminOnly, authenticate, tenantIdOf } from '../auth/middleware';
import { notFound } from '../../lib/errors';
import * as tenants from './service';

const CreateTenantSchema = z.object({
  name: z.string().trim().min(1).max(200),
});

const CreateApiKeySchema = z.object({
  scopes: z
    .array(z.string().trim().min(1).max(64))
    .max(32)
    .optional(),
});

const TenantParams = z.object({ tenantId: z.string().uuid() });
const ApiKeyParams = z.object({ tenantId: z.string().uuid(), keyId: z.string().uuid() });

export default async function tenantRoutes(app: FastifyInstance): Promise<void> {
  // --- Admin (bootstrap) routes: guarded by X-Admin-Token -------------------
  app.post('/tenants', { preHandler: [adminOnly] }, async (req, reply) => {
    const { name } = parseOrThrow(CreateTenantSchema, req.body);
    const tenant = await tenants.createTenant(name);
    return reply.code(201).send({ tenant });
  });

  app.post('/tenants/:tenantId/api-keys', { preHandler: [adminOnly] }, async (req, reply) => {
    const { tenantId } = parseOrThrow(TenantParams, req.params);
    const { scopes } = parseOrThrow(CreateApiKeySchema, req.body ?? {});
    const apiKey = await tenants.issueApiKey(tenantId, scopes ?? []);
    // Plaintext `key` is present ONLY in this response.
    return reply.code(201).send({ apiKey });
  });

  app.get('/tenants/:tenantId/api-keys', { preHandler: [adminOnly] }, async (req) => {
    const { tenantId } = parseOrThrow(TenantParams, req.params);
    const apiKeys = await tenants.listApiKeys(tenantId);
    return { apiKeys };
  });

  app.delete(
    '/tenants/:tenantId/api-keys/:keyId',
    { preHandler: [adminOnly] },
    async (req) => {
      const { tenantId, keyId } = parseOrThrow(ApiKeyParams, req.params);
      const apiKey = await tenants.revokeApiKey(tenantId, keyId);
      return { apiKey };
    },
  );

  // --- Tenant self-service (API key auth) ----------------------------------
  app.get('/tenants/current', { preHandler: [authenticate] }, async (req) => {
    const tenant = await tenants.getTenant(tenantIdOf(req));
    if (!tenant) throw notFound('tenant_not_found', 'tenant does not exist');
    return { tenant };
  });
}
