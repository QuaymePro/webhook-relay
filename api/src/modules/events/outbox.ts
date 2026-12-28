import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { deliveries, endpoints, events, outbox, type EventRow } from '../../db/schema';
import { AppError } from '../../lib/errors';

export const IngestEventSchema = z.object({
  type: z.string().trim().min(1).max(128),
  payload: z.record(z.unknown()),
});

export interface IngestResult {
  event: EventRow;
  duplicate: boolean;
}

/**
 * The critical path. ONE transaction writes:
 *   1. the immutable event (deduplicated by tenant_id + idempotency_key),
 *   2. the outbox row (transactional outbox pattern — no dual write),
 *   3. one delivery row per matching active endpoint (UNIQUE(event_id, endpoint_id)
 *      makes fan-out idempotent),
 *   4. a best-effort pg_notify so the dispatcher wakes immediately.
 *
 * If the NOTIFY is lost, the dispatcher's poller catches the outbox row. If the
 * transaction fails, nothing is partially written.
 */
export async function ingestEvent(
  tenantId: string,
  idempotencyKey: string | undefined,
  input: unknown,
): Promise<IngestResult> {
  const { type, payload } = IngestEventSchema.parse(input);

  return db.transaction(async (tx) => {
    // 1. Insert the event. Duplicate (tenant, idempotency_key) -> no row returned.
    const inserted = await tx
      .insert(events)
      .values({ tenantId, type, payload, idempotencyKey: idempotencyKey ?? null })
      .onConflictDoNothing({ target: [events.tenantId, events.idempotencyKey] })
      .returning();

    const event = inserted[0];
    if (!event) {
      if (!idempotencyKey) {
        throw new AppError(409, 'ingest_conflict', 'event insert conflicted unexpectedly');
      }
      // Client retry: return the original event, idempotently.
      const [existing] = await tx
        .select()
        .from(events)
        .where(and(eq(events.tenantId, tenantId), eq(events.idempotencyKey, idempotencyKey)))
        .limit(1);
      if (!existing) {
        throw new AppError(
          409,
          'ingest_conflict',
          'event insert conflicted but no existing event could be found',
        );
      }
      return { event: existing, duplicate: true };
    }

    // 2. Outbox row in the SAME transaction.
    await tx.insert(outbox).values({ eventId: event.id, tenantId });

    // 3. Fan out to matching active endpoints — still in the same transaction.
    const matching = await tx
      .select({ id: endpoints.id })
      .from(endpoints)
      .where(
        and(
          eq(endpoints.tenantId, tenantId),
          eq(endpoints.active, true),
          sql`${type} = ANY(${endpoints.eventTypes})`,
        ),
      );

    if (matching.length > 0) {
      await tx
        .insert(deliveries)
        .values(matching.map((e) => ({ eventId: event.id, endpointId: e.id, tenantId })))
        .onConflictDoNothing({ target: [deliveries.eventId, deliveries.endpointId] });
    }

    // 4. Wake up the dispatcher. Best-effort; the outbox poller is the safety net.
    await tx.execute(sql`SELECT pg_notify('outbox', ${event.id})`);

    return { event, duplicate: false };
  });
}
