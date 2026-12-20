import type { FastifyInstance } from 'fastify';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { createCatalogService } from '../services/catalog.service.js';

export async function registerCatalogRoutes(
  app: FastifyInstance,
  catalog: ReturnType<typeof createCatalogService>
): Promise<void> {
  await app.register(
    async (r) => {
      r.get(
        '/integrations/catalog',
        { preHandler: requirePermission(PERMISSIONS.INTEGRATIONS.READ) },
        async (request, reply) => {
          const { user } = request as unknown as { user?: { sub?: string } };
          const data = await catalog.listCatalog(user?.sub);
          reply.header('Cache-Control', 'no-store');
          return reply.send({ success: true, data });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
