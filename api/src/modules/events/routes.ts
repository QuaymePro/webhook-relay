import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eventsDuplicateTotal, eventsIngestedTotal } from '../../plugins/metrics';
import { normalizeIdempotencyKey } from '../../lib/idempotency';
import { parseLimit } from '../../lib/pagination';
import { parseOrThrow } from '../../lib/validation';
import { authenticate, requireScope, SCOPE, tenantIdOf } from '../auth/middleware';
import * as events from './service';

const EventIdParams = z.object({ id: z.string().uuid() });

const ListEventsQuery = z.object({
  type: z.string().trim().min(1).max(128).optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
});

export default async function eventRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/events',
    { preHandler: [authenticate, requireScope(SCOPE.eventsWrite)] },
    async (req, reply) => {
      const tenantId = tenantIdOf(req);
      const idempotencyKey = normalizeIdempotencyKey(req.headers['idempotency-key']);
      // ZodError from ingestEvent is converted to 400 by the global error handler.
      const result = await events.ingestEvent(tenantId, idempotencyKey, req.body);

      if (result.duplicate) {
        eventsDuplicateTotal.inc({ tenant_id: tenantId });
      } else {
        eventsIngestedTotal.inc({ tenant_id: tenantId, event_type: result.event.type });
      }

      return reply.code(result.duplicate ? 200 : 201).send(result);
    },
  );

  app.get(
    '/events',
    { preHandler: [authenticate, requireScope(SCOPE.eventsRead)] },
    async (req) => {
      const query = parseOrThrow(ListEventsQuery, req.query);
      return events.listEvents(tenantIdOf(req), {
        type: query.type,
        limit: parseLimit(query.limit),
        cursor: query.cursor,
      });
    },
  );

  app.get(
    '/events/:id',
    { preHandler: [authenticate, requireScope(SCOPE.eventsRead)] },
    async (req) => {
      const { id } = parseOrThrow(EventIdParams, req.params);
      return events.getEventWithDeliveries(tenantIdOf(req), id);
    },
  );
}
