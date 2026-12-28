import { randomBytes } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/client';
import { endpoints } from '../../db/schema';
import { encryptSecret } from '../../lib/crypto';
import { notFound } from '../../lib/errors';
import { validateEndpointUrl } from '../../lib/ssrf';
import type { CreateEndpointInput, UpdateEndpointInput } from './schema';

/** Public projection — secrets NEVER leave the service through these fields. */
const publicColumns = {
  id: endpoints.id,
  tenantId: endpoints.tenantId,
  url: endpoints.url,
  description: endpoints.description,
  eventTypes: endpoints.eventTypes,
  active: endpoints.active,
  rateLimitRps: endpoints.rateLimitRps,
  createdAt: endpoints.createdAt,
};

export type EndpointDto = {
  id: string;
  tenantId: string;
  url: string;
  description: string | null;
  eventTypes: string[];
  active: boolean;
  rateLimitRps: number;
  createdAt: Date;
};

export interface CreatedEndpointDto {
  endpoint: EndpointDto;
  /** Plaintext signing secret, shown exactly once at creation. */
  secret: string;
}

function generateSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('hex')}`;
}

function normalizeEventTypes(types: string[]): string[] {
  return Array.from(new Set(types.map((t) => t.trim()).filter(Boolean)));
}

export async function createEndpoint(
  tenantId: string,
  input: CreateEndpointInput,
): Promise<CreatedEndpointDto> {
  // Validate BEFORE persisting: DNS resolution + private/metadata IP checks.
  await validateEndpointUrl(input.url);

  const secret = generateSigningSecret();
  const [row] = await db
    .insert(endpoints)
    .values({
      tenantId,
      url: input.url,
      description: input.description ?? null,
      secret: encryptSecret(secret),
      eventTypes: normalizeEventTypes(input.eventTypes),
      active: input.active ?? true,
      rateLimitRps: input.rateLimitRps ?? 50,
    })
    .returning(publicColumns);

  return { endpoint: row, secret };
}

export async function listEndpoints(tenantId: string): Promise<EndpointDto[]> {
  return db
    .select(publicColumns)
    .from(endpoints)
    .where(eq(endpoints.tenantId, tenantId))
    .orderBy(desc(endpoints.createdAt));
}

export async function getEndpoint(tenantId: string, id: string): Promise<EndpointDto> {
  const [row] = await db
    .select(publicColumns)
    .from(endpoints)
    .where(and(eq(endpoints.id, id), eq(endpoints.tenantId, tenantId)))
    .limit(1);
  if (!row) throw notFound('endpoint_not_found', 'endpoint does not exist');
  return row;
}

export async function updateEndpoint(
  tenantId: string,
  id: string,
  input: UpdateEndpointInput,
): Promise<EndpointDto> {
  const [existing] = await db
    .select({ id: endpoints.id, url: endpoints.url })
    .from(endpoints)
    .where(and(eq(endpoints.id, id), eq(endpoints.tenantId, tenantId)))
    .limit(1);
  if (!existing) throw notFound('endpoint_not_found', 'endpoint does not exist');

  if (input.url !== undefined) {
    // Re-validate on URL change — a tenant must not PATCH their way to an SSRF target.
    await validateEndpointUrl(input.url);
  }

  const patch: Partial<typeof endpoints.$inferInsert> = {};
  if (input.url !== undefined) patch.url = input.url;
  if (input.description !== undefined) patch.description = input.description ?? null;
  if (input.eventTypes !== undefined) patch.eventTypes = normalizeEventTypes(input.eventTypes);
  if (input.active !== undefined) patch.active = input.active;
  if (input.rateLimitRps !== undefined) patch.rateLimitRps = input.rateLimitRps;

  const [row] = await db
    .update(endpoints)
    .set(patch)
    .where(and(eq(endpoints.id, id), eq(endpoints.tenantId, tenantId)))
    .returning(publicColumns);
  if (!row) throw notFound('endpoint_not_found', 'endpoint does not exist');
  return row;
}

export async function deleteEndpoint(tenantId: string, id: string): Promise<void> {
  const deleted = await db
    .delete(endpoints)
    .where(and(eq(endpoints.id, id), eq(endpoints.tenantId, tenantId)))
    .returning({ id: endpoints.id });
  if (deleted.length === 0) throw notFound('endpoint_not_found', 'endpoint does not exist');
}

export interface RotatedSecretDto {
  id: string;
  /** New plaintext secret — shown exactly once. */
  secret: string;
  previousSecretExpiresAt: Date | null;
}

/**
 * Rotates the signing secret. The old secret is retained (encrypted) for the
 * grace window so the worker can dual-sign in-flight deliveries during rollout.
 */
export async function rotateSecret(
  tenantId: string,
  id: string,
  gracePeriodSeconds: number,
): Promise<RotatedSecretDto> {
  const [existing] = await db
    .select({ id: endpoints.id, secret: endpoints.secret })
    .from(endpoints)
    .where(and(eq(endpoints.id, id), eq(endpoints.tenantId, tenantId)))
    .limit(1);
  if (!existing) throw notFound('endpoint_not_found', 'endpoint does not exist');

  const newSecret = generateSigningSecret();
  const grace = gracePeriodSeconds > 0;
  const expiresAt = grace ? new Date(Date.now() + gracePeriodSeconds * 1000) : null;

  await db
    .update(endpoints)
    .set({
      secret: encryptSecret(newSecret),
      previousSecret: grace ? existing.secret : null,
      previousSecretExpiresAt: expiresAt,
    })
    .where(and(eq(endpoints.id, id), eq(endpoints.tenantId, tenantId)));

  return { id, secret: newSecret, previousSecretExpiresAt: expiresAt };
}
