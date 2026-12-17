import { adminJobs, isAdmin, transferRequest } from '../lib/crm-admin-jobs.js';
import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import type { NexusProducer } from '@nexus/kafka';
import type { AuthPrisma } from '../prisma.js';

export async function registerDataOwnershipRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma,
  producer: NexusProducer
): Promise<void> {
  await app.register(async (r) => {
    const jobs = adminJobs(prisma);
    r.post('/data-ownership/transfer', async (req, reply) => {
      const jwt = req.user as JwtPayload;
      if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: 'Administrator required' });
      const input = transferRequest.safeParse(req.body);
      if (!input.success) return reply.code(400).send({ success: false, error: 'Choose different users and valid CRM modules' });
      const data = await jobs.start(jwt, input.data);
      await producer.publish('data.ownership.transfer', {
        type: 'data.ownership.transfer', tenantId: jwt.tenantId,
        payload: { jobId: data.id, requestedBy: jwt.sub, modules: input.data.modules, status: data.status },
      }).catch(() => req.log.warn({ jobId: data.id }, 'Transfer metric unavailable'));
      return reply.code(201).send({ success: true, data });
    });

    r.get('/data-ownership/users', async (req, reply) => {
      const jwt = req.user as JwtPayload;
      if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: 'Administrator required' });
      const data = await prisma.user.findMany({
        where: { tenantId: jwt.tenantId },
        select: { id: true, firstName: true, lastName: true, isActive: true },
        orderBy: { id: 'asc' },
      });
      return reply.header('cache-control', 'private, no-store').send({ success: true, data });
    });

    r.get('/data-ownership/jobs', async (req, reply) => {
      const jwt = req.user as JwtPayload;
      if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: 'Administrator required' });
      return reply.header('cache-control', 'no-store').send({ success: true, data: await jobs.list(jwt.tenantId) });
    });

    r.post('/data-ownership/jobs/:id/retry', async (req, reply) => {
      const jwt = req.user as JwtPayload;
      if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: 'Administrator required' });
      const data = await jobs.retry(jwt, (req.params as { id: string }).id);
      if (!data) return reply.code(409).send({ success: false, error: 'No failed job to retry' });
      return reply.send({ success: true, data });
    });

    r.get('/data-ownership/jobs/:id/result', async (req, reply) => {
      const jwt = req.user as JwtPayload;
      if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: 'Administrator required' });
      const data = await jobs.download(jwt, (req.params as { id: string }).id);
      if (!data) return reply.code(404).send({ success: false, error: 'Export expired or unavailable' });
      return reply.header('cache-control', 'private, no-store').send({ success: true, data });
    });

    // Deprecated: use POST /gdpr/erasure instead (canonical endpoint with DB record + audit trail)
    r.post('/data-ownership/gdpr-erasure', async (_req, reply) => {
      return reply.code(301).redirect('/api/v1/gdpr/erasure');
    });

    r.get('/data-ownership/audit', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      if (!isAdmin(jwt)) return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Forbidden', requestId: req.id } });
      const { resource, limit = '50', offset = '0' } = req.query as { resource?: string; limit?: string; offset?: string };
      const where: Record<string, unknown> = { tenantId: jwt.tenantId };
      if (resource) where.resource = resource;

      const [total, logs] = await Promise.all([
        (prisma as any).auditLog.count({ where }),
        (prisma as any).auditLog.findMany({
          where,
          include: { user: { select: { firstName: true, lastName: true, email: true } } },
          orderBy: { createdAt: 'desc' },
          take: Number(limit),
          skip: Number(offset),
        }),
      ]);

      return reply.send({ success: true, data: { total, logs } });
    });
  }, { prefix: '/api/v1' });
}
