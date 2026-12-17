import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { AuthPrisma } from '../prisma.js';

const operation = z.object({
  source: z.enum(['mail', 'import', 'erp', 'governance']),
  record: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/),
  action: z.enum(['CLAIM', 'RETRY_REQUESTED']),
});

export async function registerOperationRoutes(app: FastifyInstance, db: AuthPrisma) {
  const protection = { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) };
  app.get('/api/v1/operations/history', protection, async req => {
    const { tenantId } = req.user as JwtPayload;
    const rows = await db.auditLog.findMany({
      where: { tenantId, resource: 'operator_work' }, take: 500, orderBy: { createdAt: 'desc' },
      select: { resourceId: true, userId: true, createdAt: true, action: true },
    });
    return { success: true, data: rows };
  });
  app.post('/api/v1/operations/history', protection, async req => {
    const { tenantId, sub } = req.user as JwtPayload;
    const { source, record, action } = operation.parse(req.body);
    const row = await db.auditLog.create({ data: {
      tenantId, userId: sub, action, resource: 'operator_work', resourceId: source + '/' + record,
    } });
    return { success: true, data: { id: row.id } };
  });
}
