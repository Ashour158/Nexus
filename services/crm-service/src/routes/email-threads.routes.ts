import type { FastifyInstance } from 'fastify';
import { parentSharingRefusal } from '../lib/record-sharing-guard.js';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { z } from 'zod';
import type { CrmPrisma } from '../prisma.js';

const ListQuery = z.object({
  contactId: z.string().cuid().optional(),
  accountId: z.string().cuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const IdParam = z.object({ id: z.string().cuid() });

export async function registerEmailThreadsRoutes(app: FastifyInstance, prisma: CrmPrisma) {
  await app.register(
    async (r) => {
      r.get(
        '/email-threads',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const q = ListQuery.parse(request.query);
          const jwt = request.user as JwtPayload;
          // Record-level sharing: a list filtered by a parent record the caller
          // cannot read is the same leak as the tab, expressed as a list.
          const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', q.accountId], ['contact', q.contactId]], request.headers.authorization);
          if (denied) return reply.code(denied.status).send(denied.body);
          const where = {
            tenantId: jwt.tenantId,
            contactId: q.contactId,
            accountId: q.accountId,
          };
          const data = await prisma.emailThread.findMany({
            where,
            skip: (q.page - 1) * q.limit,
            take: q.limit,
            orderBy: { lastMessageAt: 'desc' },
          });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/email-threads/:id',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const { id } = IdParam.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await prisma.emailThread.findFirst({
            where: { tenantId: jwt.tenantId, id },
            include: { messages: { orderBy: { sentAt: 'desc' } } },
          });
          if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          return reply.send({ success: true, data });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
