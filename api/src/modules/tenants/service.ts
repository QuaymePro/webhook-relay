import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/client';
import { apiKeys, tenants } from '../../db/schema';
import { notFound } from '../../lib/errors';
import { generateApiKey, hashApiKey } from '../auth/api-keys';

export interface TenantDto {
  id: string;
  name: string;
  createdAt: Date;
}

export interface IssuedApiKeyDto {
  id: string;
  tenantId: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: Date;
  /** Plaintext key — returned exactly once at creation time. */
  key: string;
}

export interface ApiKeyDto {
  id: string;
  tenantId: string;
  keyPrefix: string;
  scopes: string[];
  revokedAt: Date | null;
  createdAt: Date;
}

export async function createTenant(name: string): Promise<TenantDto> {
  const [row] = await db.insert(tenants).values({ name }).returning({
    id: tenants.id,
    name: tenants.name,
    createdAt: tenants.createdAt,
  });
  return row;
}

export async function getTenant(tenantId: string): Promise<TenantDto | null> {
  const [row] = await db
    .select({ id: tenants.id, name: tenants.name, createdAt: tenants.createdAt })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  return row ?? null;
}

export async function issueApiKey(tenantId: string, scopes: string[]): Promise<IssuedApiKeyDto> {
  const tenant = await getTenant(tenantId);
  if (!tenant) throw notFound('tenant_not_found', 'tenant does not exist');
  const { key, keyHash, keyPrefix } = generateApiKey();
  const normalizedScopes = Array.from(new Set(scopes));
  const [row] = await db
    .insert(apiKeys)
    .values({ tenantId, keyHash, keyPrefix, scopes: normalizedScopes })
    .returning({
      id: apiKeys.id,
      tenantId: apiKeys.tenantId,
      keyPrefix: apiKeys.keyPrefix,
      scopes: apiKeys.scopes,
      createdAt: apiKeys.createdAt,
    });
  return { ...row, key };
}

export async function listApiKeys(tenantId: string): Promise<ApiKeyDto[]> {
  const tenant = await getTenant(tenantId);
  if (!tenant) throw notFound('tenant_not_found', 'tenant does not exist');
  return db
    .select({
      id: apiKeys.id,
      tenantId: apiKeys.tenantId,
      keyPrefix: apiKeys.keyPrefix,
      scopes: apiKeys.scopes,
      revokedAt: apiKeys.revokedAt,
      createdAt: apiKeys.createdAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.tenantId, tenantId))
    .orderBy(desc(apiKeys.createdAt));
}

const apiKeyColumns = {
  id: apiKeys.id,
  tenantId: apiKeys.tenantId,
  keyPrefix: apiKeys.keyPrefix,
  scopes: apiKeys.scopes,
  revokedAt: apiKeys.revokedAt,
  createdAt: apiKeys.createdAt,
};

export async function revokeApiKey(tenantId: string, keyId: string): Promise<ApiKeyDto> {
  const [existing] = await db
    .select(apiKeyColumns)
    .from(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.tenantId, tenantId)))
    .limit(1);
  if (!existing) throw notFound('api_key_not_found', 'API key does not exist');
  if (existing.revokedAt) return existing; // revoke is idempotent

  const [row] = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.tenantId, tenantId)))
    .returning(apiKeyColumns);
  return row;
}

// Re-exported so seed/tests can reuse the hashing function without importing auth internals.
export { hashApiKey };
