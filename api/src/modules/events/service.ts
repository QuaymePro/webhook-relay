import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { deliveries, endpoints, events, type EventRow } from '../../db/schema';
import { notFound } from '../../lib/errors';
import { decodeCursor, encodeCursor } from '../../lib/pagination';

export { ingestEvent, IngestEventSchema, type IngestResult } from './outbox';

export interface ListEventsInput {
  type?: string;
  limit: number;
  cursor?: string;
}

export interface ListEventsResult {
  events: EventRow[];
  nextCursor: string | null;
}

export async function listEvents(
  tenantId: string,
  input: ListEventsInput,
): Promise<ListEventsResult> {
  const conditions = [eq(events.tenantId, tenantId)];
  if (input.type) conditions.push(eq(events.type, input.type));
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor);
    conditions.push(
      sql`(${events.createdAt}, ${events.id}) < (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`,
    );
  }

  const rows = await db
    .select()
    .from(events)
    .where(and(...conditions))
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(input.limit + 1);

  const hasMore = rows.length > input.limit;
  const page = hasMore ? rows.slice(0, input.limit) : rows;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;

  return { events: page, nextCursor };
}

export interface EventDeliveryStatus {
  id: string;
  endpointId: string;
  endpointUrl: string | null;
  status: string;
  attemptCount: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: Date;
  completedAt: Date | null;
  createdAt: Date;
}

export async function getEventWithDeliveries(
  tenantId: string,
  id: string,
): Promise<{ event: EventRow; deliveries: EventDeliveryStatus[] }> {
  const [event] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, id), eq(events.tenantId, tenantId)))
    .limit(1);
  if (!event) throw notFound('event_not_found', 'event does not exist');

  const deliveryRows = await db
    .select({
      id: deliveries.id,
      endpointId: deliveries.endpointId,
      endpointUrl: endpoints.url,
      status: deliveries.status,
      attemptCount: deliveries.attemptCount,
      lastStatusCode: deliveries.lastStatusCode,
      lastError: deliveries.lastError,
      nextAttemptAt: deliveries.nextAttemptAt,
      completedAt: deliveries.completedAt,
      createdAt: deliveries.createdAt,
    })
    .from(deliveries)
    .leftJoin(endpoints, eq(endpoints.id, deliveries.endpointId))
    .where(and(eq(deliveries.eventId, id), eq(deliveries.tenantId, tenantId)))
    .orderBy(asc(deliveries.createdAt));

  return { event, deliveries: deliveryRows };
}
