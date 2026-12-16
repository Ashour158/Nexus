import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { verifyInternalServiceToken, runInTenantScope } from '@nexus/service-utils';
import type { ReportingPrisma } from '../prisma.js';

const page = z.object({ limit: z.coerce.number().int().min(1).max(201).default(51), afterId: z.string().min(1).max(256).optional() });

export function registerObjectReads(app: FastifyInstance, prisma: ReportingPrisma) {
  async function read(req: FastifyRequest, reply: FastifyReply) {
    const tenantId = req.headers['x-tenant-id'];
    if (!verifyInternalServiceToken(req.headers['x-service-token']) || typeof tenantId !== 'string' || !tenantId.trim()) {
      return reply.code(403).send({ success: false });
    }
    const query = page.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ success: false });
    const { id } = req.params as { id?: string; apiName: string };
    const { afterId, limit } = query.data;
    const cursor = id ? { id } : afterId ? { id: { gt: afterId } } : {};
    return runInTenantScope({ tenantId }, async () => {
      // A token cannot act as the owner of a private report. Omit recipients and stored filters.
      const rows = await prisma.savedReport.findMany({
        where: { tenantId, isShared: true, ...cursor },
        select: { id: true, name: true, description: true, objectType: true, columns: true, createdAt: true, updatedAt: true },
        orderBy: { id: 'asc' }, take: id ? 1 : limit,
      });
      if (id && !rows.length) return reply.code(404).send({ success: false });
      return { success: true, data: id ? rows[0] : rows };
    });
  }
  app.get('/api/v1/internal/public/objects/reports', read);
  app.get('/api/v1/internal/public/objects/reports/:id', read);
}
