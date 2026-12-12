import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { createKnowledgeService } from '../services/knowledge.service.js';
import { runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';

/**
 * Batch article lookup for other services (ticket-service hydrates the article
 * titles attached to a ticket). Service-token only: `x-service-token` must match
 * INTERNAL_SERVICE_TOKEN, and the tenant comes from the `x-tenant-id` header, so
 * this is a cross-tenant read surface and an unset token fails closed.
 */
export async function registerInternalArticleRoutes(
  app: FastifyInstance,
  knowledge: ReturnType<typeof createKnowledgeService>
): Promise<void> {
  await app.register(
    async (r) => {
      r.get('/internal/knowledge/articles', async (request: FastifyRequest, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({
            success: false,
            error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: String(request.id) },
          });
        }

        const headerTenant = request.headers['x-tenant-id'];
        const tenantId = typeof headerTenant === 'string' ? headerTenant : '';
        if (!tenantId) {
          return reply.code(400).send({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: 'x-tenant-id is required', requestId: String(request.id) },
          });
        }

        const query = request.query as { ids?: string };
        const ids = (query.ids ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean);
        if (ids.length === 0) {
          return reply.send({ success: true, data: { items: [] } });
        }

        const items = await runInTenantScope({ tenantId }, () =>
          knowledge.getArticleSummaries(tenantId, ids)
        );
        return reply.send({ success: true, data: { items } });
      });
    },
    { prefix: '/api/v1' }
  );
}
