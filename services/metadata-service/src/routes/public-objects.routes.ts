import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { verifyInternalServiceToken, runInTenantScope } from '@nexus/service-utils';
import type { MetadataPrisma } from '../prisma.js';

const page = z.object({ limit: z.coerce.number().int().min(1).max(201).default(51), afterId: z.string().min(1).max(256).optional() });

export function registerObjectReads(app: FastifyInstance, prisma: MetadataPrisma) {
  async function read(req: FastifyRequest, reply: FastifyReply) {
    const tenantId = req.headers['x-tenant-id'];
    if (!verifyInternalServiceToken(req.headers['x-service-token']) || typeof tenantId !== 'string' || !tenantId.trim()) {
      return reply.code(403).send({ success: false });
    }
    const query = page.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ success: false });
    const { id, apiName } = req.params as { id?: string; apiName: string };
    const { afterId, limit } = query.data;
    const cursor = id ? { id } : afterId ? { id: { gt: afterId } } : {};
    return runInTenantScope({ tenantId }, async () => {
      const module = await prisma.customModule.findFirst({ where: { tenantId, apiName, isActive: true }, select: { id: true } });
      if (!module) return reply.code(404).send({ success: false });
      // Public API tokens carry object scopes but no user role context.
      const restricted = await prisma.fieldPermission.findFirst({
        where: { tenantId, objectType: { in: [module.id, apiName] } }, select: { id: true },
      });
      if (restricted) return reply.code(403).send({ success: false });
      const rows = await prisma.customRecord.findMany({
        where: { tenantId, moduleId: module.id, archivedAt: null, ...cursor },
        select: { id: true, data: true, createdAt: true, updatedAt: true },
        orderBy: { id: 'asc' }, take: id ? 1 : limit,
      });
      if (id && !rows.length) return reply.code(404).send({ success: false });
      return { success: true, data: id ? rows[0] : rows };
    });
  }
  app.get('/api/v1/internal/public/objects/custom-objects/:apiName', read);
  app.get('/api/v1/internal/public/objects/custom-objects/:apiName/:id', read);
}
