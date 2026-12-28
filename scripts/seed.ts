import { eq } from 'drizzle-orm';
import { closeDb, db, pool } from '../api/src/db/client';
import { runMigrations } from '../api/src/db/migrate';
import { tenants } from '../api/src/db/schema';
import { createEndpoint } from '../api/src/modules/endpoints/service';
import { createTenant, issueApiKey } from '../api/src/modules/tenants/service';

/**
 * Seeds a demo tenant + API key (printed ONCE — it is only stored hashed) and,
 * optionally, an endpoint when SEED_ENDPOINT_URL is provided.
 *
 * Usage (from repo root, with api deps installed and Postgres reachable):
 *   npm --prefix api run seed
 *
 * Env:
 *   DATABASE_URL       (default postgres://relay:relay@localhost:5432/relay)
 *   SEED_TENANT_NAME   (default "Demo Tenant")
 *   SEED_ENDPOINT_URL  (optional e.g. https://example.com/webhook or, with
 *                       ALLOW_PRIVATE_ENDPOINTS=true, http://localhost:4000/hook)
 *   SEED_EVENT_TYPES   (default "invoice.paid,user.created,load.test")
 *   SEED_API_URL       (default http://localhost:3000 — only for the printed example)
 */
async function main(): Promise<void> {
  await runMigrations(pool);

  const tenantName = (process.env.SEED_TENANT_NAME ?? 'Demo Tenant').trim();
  const existing = await db.select().from(tenants).where(eq(tenants.name, tenantName)).limit(1);
  const tenant = existing[0] ?? (await createTenant(tenantName));

  const issued = await issueApiKey(tenant.id, ['*']);

  console.log('');
  console.log('=== Webhook Relay seed complete ===');
  console.log(`tenant_id : ${tenant.id}`);
  console.log(`tenant    : ${tenant.name}`);
  console.log(`api_key_id: ${issued.id}`);
  console.log(`api_key   : ${issued.key}`);
  console.log('  ^ shown once; only its SHA-256 hash is stored. Export it as API_KEY for load tests.');

  const endpointUrl = process.env.SEED_ENDPOINT_URL?.trim();
  if (endpointUrl) {
    const eventTypes = (process.env.SEED_EVENT_TYPES ?? 'invoice.paid,user.created,load.test')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const created = await createEndpoint(tenant.id, {
      url: endpointUrl,
      description: 'Seed endpoint',
      eventTypes,
      active: true,
    });
    console.log(`endpoint  : ${created.endpoint.id} -> ${created.endpoint.url}`);
    console.log(`events    : ${created.endpoint.eventTypes.join(', ')}`);
    console.log(`secret    : ${created.secret}`);
    console.log('  ^ shown once; only AES-256-GCM ciphertext is stored. Never log this in production.');
  }

  const apiUrl = process.env.SEED_API_URL ?? 'http://localhost:3000';
  console.log('');
  console.log('Try it:');
  console.log(`  curl -sS -X POST ${apiUrl}/v1/events \\`);
  console.log(`    -H "Authorization: Bearer ${issued.key}" \\`);
  console.log(`    -H "Content-Type: application/json" \\`);
  console.log(`    -H "Idempotency-Key: demo-$(date +%s)" \\`);
  console.log(`    -d '{"type":"invoice.paid","payload":{"id":"inv_1","amount":4200}}'`);
  console.log('');
}

main()
  .catch((err) => {
    console.error('[seed] failed:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    void closeDb();
  });
