import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { CrmPrisma } from '../prisma.js';
import { ReportQuerySpecSchema, runReportQuery } from '../services/reports.query.js';

export async function registerCrmReportsRoutes(app: FastifyInstance, prisma: CrmPrisma): Promise<void> {
  await app.register(
    async (r) => {
      r.post('/reports/query', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const body = z.object({ querySpec: ReportQuerySpecSchema, params: z.record(z.string(), z.unknown()).optional() }).parse(request.body);
        const result = await runReportQuery(prisma, jwt.tenantId, body.querySpec, [{ sub: jwt.sub, roles: jwt.roles ?? [], permissions: jwt.permissions ?? [] }]);
        return reply.send({ success: true, data: result });
      });
    },
    { prefix: '/api/v1' }
  );
}
