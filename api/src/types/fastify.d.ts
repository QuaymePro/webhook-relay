import 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId?: string;
    apiKeyId?: string;
    apiKeyScopes?: string[];
    rawBody?: string;
  }
}
