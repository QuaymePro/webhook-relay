import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { deliveries, deliveryAttempts, endpoints } from '../../db/schema';
import { notFound } from '../../lib/errors';
import { decodeCursor, encodeCursor, parseLimit } from '../../lib/pagination';
import { parseOrThrow } from '../../lib/validation';
import { authenticate, requireScope, SCOPE, tenantIdOf } from '../auth/middleware';
import { replayDelivery } from './replay';

const DeliveryIdParams = z.object({ id: z.string().uuid() });

const ListDeliveriesQuery = z.object({
  status: z.enum(['pending', 'in_flight', 'succeeded', 'failed', 'dead']).optional(),
  endpointId: z.string().uuid().optional(),
  eventId: z.string().uuid().optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
});

const deliveryColumns = {
  id: deliveries.id,
  eventId: deliveries.eventId,
  endpointId: deliveries.endpointId,
  tenantId: deliveries.tenantId,
  status: deliveries.status,
  attemptCount: deliveries.attemptCount,
  nextAttemptAt: deliveries.nextAttemptAt,
  lastError: deliveries.lastError,
  lastStatusCode: deliveries.lastStatusCode,
  completedAt: deliveries.completedAt,
  createdAt: deliveries.createdAt,
};

export default async function deliveryRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/deliveries',
    { preHandler: [authenticate, requireScope(SCOPE.deliveriesRead)] },
    async (req) => {
      const query = parseOrThrow(ListDeliveriesQuery, req.query);
      const limit = parseLimit(query.limit);
      const tenantId = tenantIdOf(req);

      const conditions = [eq(deliveries.tenantId, tenantId)];
      if (query.status) conditions.push(eq(deliveries.status, query.status));
      if (query.endpointId) conditions.push(eq(deliveries.endpointId, query.endpointId));
      if (query.eventId) conditions.push(eq(deliveries.eventId, query.eventId));
      if (query.cursor) {
        const cursor = decodeCursor(query.cursor);
        conditions.push(
          sql`(${deliveries.createdAt}, ${deliveries.id}) < (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`,
        );
      }

      const rows = await db
        .select({ ...deliveryColumns, endpointUrl: endpoints.url })
        .from(deliveries)
        .leftJoin(endpoints, eq(endpoints.id, deliveries.endpointId))
        .where(and(...conditions))
        .orderBy(desc(deliveries.createdAt), desc(deliveries.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;

      return { deliveries: page, nextCursor };
    },
  );

  app.get(
    '/deliveries/:id',
    { preHandler: [authenticate, requireScope(SCOPE.deliveriesRead)] },
    async (req) => {
      const { id } = parseOrThrow(DeliveryIdParams, req.params);
      const tenantId = tenantIdOf(req);

      const [delivery] = await db
        .select({ ...deliveryColumns, endpointUrl: endpoints.url })
        .from(deliveries)
        .leftJoin(endpoints, eq(endpoints.id, deliveries.endpointId))
        .where(and(eq(deliveries.id, id), eq(deliveries.tenantId, tenantId)))
        .limit(1);
      if (!delivery) throw notFound('delivery_not_found', 'delivery does not exist');

      const attempts = await db
        .select()
        .from(deliveryAttempts)
        .where(eq(deliveryAttempts.deliveryId, id))
        .orderBy(asc(deliveryAttempts.attemptNumber), asc(deliveryAttempts.id));

      return { delivery, attempts };
    },
  );

  app.post(
    '/deliveries/:id/replay',
    { preHandler: [authenticate, requireScope(SCOPE.deliveriesWrite)] },
    async (req) => {
      const { id } = parseOrThrow(DeliveryIdParams, req.params);
      return replayDelivery(tenantIdOf(req), id);
    },
  );
}
