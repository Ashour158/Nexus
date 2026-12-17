import { adminJobs, isAdmin, exportRequest } from '../lib/crm-admin-jobs.js';
import type { JwtPayload } from '@nexus/shared-types';
import type { FastifyInstance } from 'fastify';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { AuthPrisma } from '../prisma.js';

export async function registerGdprRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma,
  producer: NexusProducer
): Promise<void> {
  await app.register(
    async (r) => {
      r.post('/gdpr/erasure', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (req, reply) => {
        const jwt = (req as unknown as { user: { tenantId: string; sub: string } }).user;
        const tenantId = jwt.tenantId;
        if (!tenantId) return reply.status(400).send({ error: 'Missing tenant context' });
        const body = (req.body ?? {}) as {
          subjectEmail?: string;
          subjectId?: string;
        };
        if (!body.subjectEmail && !body.subjectId) {
          return reply.status(400).send({ error: 'subjectEmail or subjectId required' });
        }

        const request = await prisma.gdprErasureRequest.create({
          data: {
            tenantId,
            subjectEmail: body.subjectEmail,
            subjectId: body.subjectId,
            requestedBy: jwt.sub,
            status: 'PENDING',
          },
        });

        await producer.publish('gdpr.erasure.requested', {
          type: 'gdpr.erasure.requested',
          tenantId,
          payload: {
            requestId: request.id,
            tenantId,
            subjectEmail: body.subjectEmail,
            subjectId: body.subjectId,
            requestedAt: new Date().toISOString(),
          },
        });

        return reply.status(202).send({
          requestId: request.id,
          status: 'PENDING',
          message: 'Erasure requested. Check the request status for completion.',
        });
      });

      r.get('/gdpr/erasure/:requestId', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (req, reply) => {
        const jwt = (req as unknown as { user: { tenantId: string } }).user;
        const tenantId = jwt.tenantId;
        const { requestId } = req.params as { requestId: string };
        const request = await prisma.gdprErasureRequest.findFirst({
          where: { id: requestId, tenantId },
        });
        if (!request) return reply.status(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Request not found', requestId: req.id } });
        return reply.send({ success: true, data: request });
      });

      r.post('/gdpr/export', async (req, reply) => {
        const jwt = req.user as JwtPayload;
        if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: 'Administrator required' });
        const input = exportRequest.safeParse(req.body);
        if (!input.success) return reply.code(400).send({ success: false, error: 'Provide a subject email or CRM profile ID' });
        const data = await adminJobs(prisma).start(jwt, input.data);
        await producer.publish('gdpr.export.requested', {
          type: 'gdpr.export.requested', tenantId: jwt.tenantId,
          payload: { requestId: data.id, tenantId: jwt.tenantId, requestedAt: data.createdAt.toISOString() },
        }).catch(() => req.log.warn({ jobId: data.id }, 'Export metric unavailable'));
        return reply.status(201).send({ success: true, data: { ...data, requestId: data.id } });
      });

      r.get('/gdpr/erasure', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (req, reply) => {
        const jwt = (req as unknown as { user: { tenantId: string } }).user;
        const tenantId = jwt.tenantId;
        const q = (req.query as Record<string, string>);
        const page = Math.max(1, Number(q.page ?? 1));
        const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
        const [total, requests] = await Promise.all([
          prisma.gdprErasureRequest.count({ where: { tenantId } }),
          prisma.gdprErasureRequest.findMany({
            where: { tenantId },
            orderBy: { createdAt: 'desc' },
            skip: (page - 1) * limit,
            take: limit,
          }),
        ]);
        return reply.send({ success: true, data: { rows: requests, total, page, limit } });
      });
    },
    { prefix: '/api/v1' }
  );
}
