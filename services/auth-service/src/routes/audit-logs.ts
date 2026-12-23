import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { NotFoundError, PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { IdParamSchema, PaginationSchema } from '@nexus/validation';
import type { AuthPrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';

/**
 * Registers `/api/v1/audit-logs/*` routes (Section 34.1).
 */
export async function registerAuditLogsRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.post('/audit-logs/setup-template', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          if (!jwt.roles.includes('SUPER_ADMIN')) return reply.code(403).send({ success: false });
          const entry = z.object({
            template: z.enum(['regulated','product','services']),
            status: z.enum(['started','completed','interrupted']),
            objects: z.array(z.object({
              label: z.string().min(1).max(180),
              id: z.string().max(120).optional(),
              status: z.enum(['created','failed','reused']),
            })).max(100),
          }).parse(request.body);
          await prisma.auditLog.create({data:{
            tenantId: jwt.tenantId, userId: jwt.sub,
            action: 'Template installation ' + entry.status, resource: 'Guided setup',
            resourceId: entry.template, newValue: entry,
          }});
          return reply.code(201).send({success:true});
        });
      r.get(
        '/audit-logs',
        { preHandler: requirePermission(PERMISSIONS.AUDIT.READ) },
        async (request, reply) => {
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const where = { tenantId: jwt.tenantId };
          const [total, rows] = await Promise.all([
            prisma.auditLog.count({ where }),
            prisma.auditLog.findMany({
              where,
              include:{user:{select:{firstName:true,lastName:true}}},
              skip: (q.page - 1) * q.limit,
              take: q.limit,
              orderBy: { createdAt: q.sortDir === 'asc' ? 'asc' : 'desc' },
            }),
          ]);
          return reply.send({
            success: true,
            data: toPaginatedResult(rows, total, q.page, q.limit),
          });
        }
      );

      r.get(
        '/audit-logs/:id',
        { preHandler: requirePermission(PERMISSIONS.AUDIT.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const row = await prisma.auditLog.findFirst({ where: { id, tenantId: jwt.tenantId } });
          if (!row) throw new NotFoundError('AuditLog', id);
          return reply.send({ success: true, data: row });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
