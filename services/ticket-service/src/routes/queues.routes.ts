import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import type { QueuesService } from '../services/queues.service.js';

const CHANNELS = ['EMAIL', 'WEB', 'PHONE', 'CHAT', 'API'] as const;
const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
const SUPPORT_LEVELS = ['BASIC', 'STANDARD', 'PREMIUM'] as const;
const STRATEGIES = ['MANUAL', 'ROUND_ROBIN', 'LEAST_BUSY'] as const;

const Id = z.object({ id: z.string().min(1) });

const QueueBody = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(500).nullable().optional(),
  channel: z.enum(CHANNELS).nullable().optional(),
  teamId: z.string().nullable().optional(),
  memberIds: z.array(z.string()).max(200).optional(),
  strategy: z.enum(STRATEGIES).optional(),
  capacity: z.number().int().positive().nullable().optional(),
  isDefault: z.boolean().optional(),
  active: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
});

const QueuePatch = QueueBody.partial();

const RuleBody = z.object({
  name: z.string().min(1).max(120),
  position: z.number().int().min(0).optional(),
  active: z.boolean().optional(),
  channel: z.enum(CHANNELS).nullable().optional(),
  priority: z.enum(PRIORITIES).nullable().optional(),
  supportLevel: z.enum(SUPPORT_LEVELS).nullable().optional(),
  matchTags: z.array(z.string()).max(20).optional(),
  subjectContains: z.string().max(200).nullable().optional(),
  queueId: z.string().min(1),
});

const RulePatch = RuleBody.partial();

const QueueTicketsQuery = z.object({
  status: z.string().optional(),
  assigneeId: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function ctx(request: FastifyRequest) {
  const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
  return { tenantId: user.tenantId, actorId: user.sub };
}

function notFound(reply: any, request: FastifyRequest, what = 'Queue') {
  return reply.code(404).send({
    success: false,
    error: { code: 'NOT_FOUND', message: `${what} not found`, requestId: request.id },
  });
}

/**
 * Queue and routing-rule administration, and the queue work list.
 *
 * Queues are configuration, so they sit behind SETTINGS.UPDATE for writes and
 * TICKETS.READ for the work list: an agent needs to see their queue, only an
 * admin reshapes it.
 */
export async function registerQueueRoutes(
  app: FastifyInstance,
  queues: QueuesService
): Promise<void> {
  const T = PERMISSIONS.TICKETS;
  const S = PERMISSIONS.SETTINGS;

  app.get('/api/v1/queues', { preHandler: requirePermission(T.READ) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    return reply.send({ success: true, data: await queues.listQueues(tenantId) });
  });

  app.post('/api/v1/queues', { preHandler: requirePermission(S.UPDATE) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    const body = QueueBody.safeParse(request.body);
    if (!body.success) throw new ValidationError('Invalid queue', body.error.flatten());
    return reply.code(201).send({ success: true, data: await queues.createQueue(tenantId, body.data) });
  });

  app.get('/api/v1/queues/:id', { preHandler: requirePermission(T.READ) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    const { id } = Id.parse(request.params);
    const queue = await queues.getQueue(tenantId, id);
    if (!queue) return notFound(reply, request);
    return reply.send({ success: true, data: queue });
  });

  app.patch('/api/v1/queues/:id', { preHandler: requirePermission(S.UPDATE) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    const { id } = Id.parse(request.params);
    const body = QueuePatch.safeParse(request.body);
    if (!body.success) throw new ValidationError('Invalid queue', body.error.flatten());
    const queue = await queues.updateQueue(tenantId, id, body.data);
    if (!queue) return notFound(reply, request);
    return reply.send({ success: true, data: queue });
  });

  app.delete('/api/v1/queues/:id', { preHandler: requirePermission(S.UPDATE) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    const { id } = Id.parse(request.params);
    const deleted = await queues.deleteQueue(tenantId, id);
    if (!deleted) return notFound(reply, request);
    return reply.send({ success: true, data: { id, deleted: true } });
  });

  // The queue view an agent works from: tickets in this queue, oldest urgent
  // first, with the queue's own load numbers alongside.
  app.get(
    '/api/v1/queues/:id/tickets',
    { preHandler: requirePermission(T.READ) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const { id } = Id.parse(request.params);
      const query = QueueTicketsQuery.parse(request.query);
      const result = await queues.listQueueTickets(tenantId, id, query);
      if (!result) return notFound(reply, request);
      const { queue, ...rest } = result;
      return reply.send({ success: true, queue, ...rest });
    }
  );

  app.get('/api/v1/routing-rules', { preHandler: requirePermission(T.READ) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    return reply.send({ success: true, data: await queues.listRules(tenantId) });
  });

  app.post(
    '/api/v1/routing-rules',
    { preHandler: requirePermission(S.UPDATE) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const body = RuleBody.safeParse(request.body);
      if (!body.success) throw new ValidationError('Invalid routing rule', body.error.flatten());
      const rule = await queues.createRule(tenantId, body.data);
      if (!rule) return notFound(reply, request, 'Queue');
      return reply.code(201).send({ success: true, data: rule });
    }
  );

  app.patch(
    '/api/v1/routing-rules/:id',
    { preHandler: requirePermission(S.UPDATE) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const { id } = Id.parse(request.params);
      const body = RulePatch.safeParse(request.body);
      if (!body.success) throw new ValidationError('Invalid routing rule', body.error.flatten());
      const rule = await queues.updateRule(tenantId, id, body.data);
      if (!rule) return notFound(reply, request, 'Routing rule');
      return reply.send({ success: true, data: rule });
    }
  );

  app.delete(
    '/api/v1/routing-rules/:id',
    { preHandler: requirePermission(S.UPDATE) },
    async (request, reply) => {
      const { tenantId } = ctx(request);
      const { id } = Id.parse(request.params);
      const deleted = await queues.deleteRule(tenantId, id);
      if (!deleted) return notFound(reply, request, 'Routing rule');
      return reply.send({ success: true, data: { id, deleted: true } });
    }
  );
}
