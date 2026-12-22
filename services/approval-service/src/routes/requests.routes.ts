import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission, checkPermission, callInternalService } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { ApprovalPrisma } from '../prisma.js';
import { createPoliciesService } from '../services/policies.service.js';
import { createRequestsService } from '../services/requests.service.js';
import { buildApprovalTimeline, renderApprovalTimelineText } from '../services/timeline.js';

function participant(user: { sub: string; permissions?: string[] }) {
  return checkPermission(user.permissions ?? [], 'approvals:audit') ? undefined : user.sub;
}

const IdSchema = z.object({ id: z.string().cuid() });
const QuerySchema = z.object({
  module: z.string().optional(),
  recordId: z.string().optional(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'ESCALATED', 'CANCELLED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const CreateSchema = z.object({
  policyId: z.string().cuid().optional(),
  module: z.string().min(1),
  recordId: z.string().min(1),
  data: z.record(z.string(), z.unknown()).default({}),
});
const CommentSchema = z.object({ comment: z.string().optional() });
const RejectSchema = z.object({ comment: z.string().min(1) });
const DelegateSchema = z.object({
  delegateTo: z.string().trim().min(1),
  until: z.string().datetime({ offset: true }).optional(),
  comment: z.string().optional(),
});

export async function registerRequestsRoutes(
  app: FastifyInstance,
  prisma: ApprovalPrisma,
  producer: NexusProducer
) {
  const policies = createPoliciesService(prisma);
  const requests = createRequestsService(prisma, producer);

  app.get(
    '/api/v1/approval/requests',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.READ) },
    async (request, reply) => {
      const q = QuerySchema.parse(request.query);
      const user = (request as any).user as { tenantId: string; sub: string; permissions?: string[] };
      const data = await requests.listRequests(
        user.tenantId,
        q.module,
        q.recordId,
        q.status,
        q.page,
        q.limit, participant(user)
      );
      return reply.send({ success: true, data });
    }
  );

  app.get(
    '/api/v1/approval/requests/mine',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.READ) },
    async (request, reply) => {
      const q = QuerySchema.parse(request.query);
      const user = (request as any).user as { tenantId: string; sub: string };
      const data = await requests.listMyPendingRequests(
        user.tenantId,
        user.sub,
        q.page,
        q.limit
      );
      return reply.send({ success: true, data });
    }
  );

  app.post(
    '/api/v1/approval/requests',
    { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
    async (request, reply) => {
      const body = CreateSchema.parse(request.body);
      const user = (request as any).user as { tenantId: string; sub: string };
      const policyId =
        body.policyId ??
        (await policies.findMatchingPolicy(user.tenantId, body.module, body.data))?.id;
      if (!policyId) {
        return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'No matching policy', requestId: request.id } });
      }
      const data = await requests.createRequest(
        user.tenantId,
        policyId,
        body.module,
        body.recordId,
        user.sub,
        body.data
      );
      if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Policy not found', requestId: request.id } });
      return reply.code(201).send({ success: true, data });
    }
  );

  app.get(
    '/api/v1/approval/requests/:id',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.READ) },
    async (request, reply) => {
      const { id } = IdSchema.parse(request.params);
      const user = (request as any).user as { tenantId: string; sub: string; permissions?: string[] };
      const data = await requests.getRequest(user.tenantId, id, participant(user));
      if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
      return reply.send({ success: true, data });
    }
  );

  // Readable history of one request: who it went to, what each approver did, what
  // is still outstanding. `?format=text` returns the version a human reads.
  app.get(
    '/api/v1/approval/requests/:id/timeline',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.READ) },
    async (request, reply) => {
      const { id } = IdSchema.parse(request.params);
      const q = z.object({ format: z.enum(['json', 'text']).default('json') }).parse(request.query);
      const user = (request as any).user as { tenantId: string; sub: string; permissions?: string[] };
      const data = await requests.getRequest(user.tenantId, id, participant(user));
      if (!data) {
        return reply
          .code(404)
          .send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
      }
      if (q.format === 'text') {
        return reply.type('text/plain; charset=utf-8').send(renderApprovalTimelineText(data as never));
      }
      return reply.send({ success: true, data: { timeline: buildApprovalTimeline(data as never) } });
    }
  );

  app.post(
    '/api/v1/approval/requests/:id/approve',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.DECIDE) },
    async (request, reply) => {
      const { id } = IdSchema.parse(request.params);
      const body = CommentSchema.parse(request.body);
      const user = (request as any).user as { tenantId: string; sub: string };
      const data = await requests.approve(user.tenantId, id, user.sub, body.comment);
      if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found or not approver', requestId: request.id } });
      return reply.send({ success: true, data });
    }
  );

  app.post(
    '/api/v1/approval/requests/:id/reject',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.DECIDE) },
    async (request, reply) => {
      const { id } = IdSchema.parse(request.params);
      const body = RejectSchema.parse(request.body);
      const user = (request as any).user as { tenantId: string; sub: string };
      const data = await requests.reject(user.tenantId, id, user.sub, body.comment);
      if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found or not approver', requestId: request.id } });
      return reply.send({ success: true, data });
    }
  );

  app.post(
    '/api/v1/approval/requests/:id/delegate',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.DELEGATE) },
    async (request, reply) => {
      const { id } = IdSchema.parse(request.params);
      const body = DelegateSchema.parse(request.body);
      const user = (request as any).user as { tenantId: string; sub: string };
      const target = await callInternalService<{ data: Array<{ id: string; eligible: boolean }> }>({
        service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://localhost:3000',
        tenantId: user.tenantId, method: 'POST', path: '/api/v1/internal/statement-names',
        body: { ids: [body.delegateTo], approvalOwnersOnly: true }, timeoutMs: 3000,
      });
      if (!target.data.some(item => item.id === body.delegateTo && item.eligible)) {
        return reply.code(400).send({ success: false, error: { code: 'INVALID_TARGET', message: 'Choose an active approver in this workspace.' } });
      }
      const result = await requests.delegate(
        user.tenantId,
        id,
        user.sub,
        body.delegateTo,
        body.comment,
        body.until ? new Date(body.until) : undefined
      );
      if ('error' in result && result.error) {
        const code = result.error;
        const status = code === 'NOT_DELEGABLE' || code === 'INVALID_TARGET' ? 400 : 404;
        const message =
          code === 'NOT_DELEGABLE'
            ? 'Step is not delegable'
            : code === 'INVALID_TARGET'
              ? 'Invalid delegate target'
              : code === 'NOT_APPROVER'
                ? 'Not the current approver'
                : 'Not found';
        return reply.code(status).send({ success: false, error: { code, message, requestId: request.id } });
      }
      return reply.send({ success: true, data: result.request });
    }
  );

  app.post(
    '/api/v1/approval/requests/:id/cancel',
    { preHandler: requirePermission(PERMISSIONS.APPROVALS.READ) },
    async (request, reply) => {
      const { id } = IdSchema.parse(request.params);
      const user = (request as any).user as { tenantId: string; sub: string; roles?: string[] };
      const data = await requests.cancel(
        user.tenantId,
        id,
        user.sub,
        Array.isArray(user.roles) &&
          user.roles.some((r) => r === 'ADMIN' || r === 'SUPER_ADMIN')
      );
      if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found or forbidden', requestId: request.id } });
      return reply.send({ success: true, data });
    }
  );
}
