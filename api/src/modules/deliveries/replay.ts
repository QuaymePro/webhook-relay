import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client';
import { deliveries, type Delivery } from '../../db/schema';
import { conflict, notFound } from '../../lib/errors';

export interface ReplayResult {
  delivery: Delivery;
  replayed: true;
}

/**
 * Re-enqueues a delivery by resetting it to `pending` with attempt_count = 0.
 * The dispatcher's due-delivery poller picks it up on the next tick. Attempt
 * history (delivery_attempts) is preserved for audit.
 */
export async function replayDelivery(tenantId: string, id: string): Promise<ReplayResult> {
  const [existing] = await db
    .select({ id: deliveries.id, status: deliveries.status })
    .from(deliveries)
    .where(and(eq(deliveries.id, id), eq(deliveries.tenantId, tenantId)))
    .limit(1);
  if (!existing) throw notFound('delivery_not_found', 'delivery does not exist');
  if (existing.status === 'in_flight') {
    throw conflict('delivery_in_flight', 'delivery is currently being attempted; retry replay later');
  }

  const [updated] = await db
    .update(deliveries)
    .set({
      status: 'pending',
      attemptCount: 0,
      nextAttemptAt: new Date(),
      completedAt: null,
      lastError: null,
      lastStatusCode: null,
    })
    .where(and(eq(deliveries.id, id), eq(deliveries.tenantId, tenantId)))
    .returning();

  return { delivery: updated, replayed: true };
}
