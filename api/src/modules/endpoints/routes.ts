import type { FastifyInstance } from 'fastify';
import { parseOrThrow } from '../../lib/validation';
import { authenticate, requireScope, SCOPE, tenantIdOf } from '../auth/middleware';
import {
  CreateEndpointSchema,
  EndpointIdParams,
  RotateSecretSchema,
  UpdateEndpointSchema,
} from './schema';
import * as endpoints from './service';

export default async function endpointRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/endpoints',
    { preHandler: [authenticate, requireScope(SCOPE.endpointsRead)] },
    async (req) => {
      const list = await endpoints.listEndpoints(tenantIdOf(req));
      return { endpoints: list };
    },
  );

  app.get(
    '/endpoints/:id',
    { preHandler: [authenticate, requireScope(SCOPE.endpointsRead)] },
    async (req) => {
      const { id } = parseOrThrow(EndpointIdParams, req.params);
      const endpoint = await endpoints.getEndpoint(tenantIdOf(req), id);
      return { endpoint };
    },
  );

  app.post(
    '/endpoints',
    { preHandler: [authenticate, requireScope(SCOPE.endpointsWrite)] },
    async (req, reply) => {
      const input = parseOrThrow(CreateEndpointSchema, req.body);
      const created = await endpoints.createEndpoint(tenantIdOf(req), input);
      // The plaintext signing `secret` is returned once and never again.
      return reply.code(201).send(created);
    },
  );

  app.patch(
    '/endpoints/:id',
    { preHandler: [authenticate, requireScope(SCOPE.endpointsWrite)] },
    async (req) => {
      const { id } = parseOrThrow(EndpointIdParams, req.params);
      const input = parseOrThrow(UpdateEndpointSchema, req.body);
      const endpoint = await endpoints.updateEndpoint(tenantIdOf(req), id, input);
      return { endpoint };
    },
  );

  app.delete(
    '/endpoints/:id',
    { preHandler: [authenticate, requireScope(SCOPE.endpointsWrite)] },
    async (req, reply) => {
      const { id } = parseOrThrow(EndpointIdParams, req.params);
      await endpoints.deleteEndpoint(tenantIdOf(req), id);
      return reply.code(204).send();
    },
  );

  app.post(
    '/endpoints/:id/rotate-secret',
    { preHandler: [authenticate, requireScope(SCOPE.endpointsWrite)] },
    async (req) => {
      const { id } = parseOrThrow(EndpointIdParams, req.params);
      const { gracePeriodSeconds } = parseOrThrow(RotateSecretSchema, req.body);
      return endpoints.rotateSecret(tenantIdOf(req), id, gracePeriodSeconds);
    },
  );
}
