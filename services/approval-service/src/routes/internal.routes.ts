import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NexusError } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { ApprovalPrisma } from '../prisma.js';
import { createPoliciesService } from '../services/policies.service.js';
import { createRequestsService } from '../services/requests.service.js';

/**
 * Internal approval-request surface for other services in the mesh.
 *
 * finance-service opens approval requests for quotes and discount requests, and
 * read them back to decide whether a quote may be sent. Every one of those calls
 * sent `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}` to the end-user routes
 * below this one — a shared secret against a route that requires a JWT, so every
 * call was 401'd, and every caller read the 401 as "no approvals needed". The
 * gates have never run.
 *
 * Contract, identical to the rest of the internal surface: `x-service-token`
 * must match INTERNAL_SERVICE_TOKEN (fail closed when it is unset), the tenant
 * comes from `x-tenant-id` and is required, and there is no `requirePermission`
 * here because a service caller has no user. The permission checks on the user
 * routes stay exactly where they are.
 */

const ListSchema = z.object({
  module: z.string().optional(),
  recordId: z.string().optional(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'ESCALATED', 'CANCELLED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const CreateSchema = z.object({
  policyId: z.string().min(1).optional(),
  module: z.string().min(1),
  recordId: z.string().min(1),
  requestedBy: z.string().min(1).optional(),
  data: z.record(z.unknown()).default({}),
});

function verifyServiceToken(req: FastifyRequest): boolean {
  const expected = process.env.INTERNAL_SERVICE_TOKEN;
  if (!expected) return false;
  return req.headers['x-service-token'] === expected;
}

function tenantIdFromHeader(req: FastifyRequest): string | null {
  const value = req.headers['x-tenant-id'];
  return typeof value === 'string' && value ? value : null;
}

export async function registerInternalApprovalRoutes(
  app: FastifyInstance,
  prisma: ApprovalPrisma,
  producer: NexusProducer
): Promise<void> {
  const policies = createPoliciesService(prisma);
  const requests = createRequestsService(prisma, producer);

  await app.register(
    async (r) => {
      r.get('/internal/approval/requests', async (request, reply) => {
        if (!verifyServiceToken(request)) throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        const tenantId = tenantIdFromHeader(request);
        if (!tenantId) throw new NexusError('BAD_REQUEST', 'x-tenant-id is required', 400);
        const q = ListSchema.parse(request.query);
        const data = await requests.listRequests(tenantId, q.module, q.recordId, q.status, q.page, q.limit);
        return reply.send({ success: true, data });
      });

      r.post('/internal/approval/requests', async (request, reply) => {
        if (!verifyServiceToken(request)) throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        const tenantId = tenantIdFromHeader(request);
        if (!tenantId) throw new NexusError('BAD_REQUEST', 'x-tenant-id is required', 400);
        const body = CreateSchema.parse(request.body ?? {});
        const policyId =
          body.policyId ?? (await policies.findMatchingPolicy(tenantId, body.module, body.data))?.id;
        if (!policyId) {
          return reply
            .code(404)
            .send({ success: false, error: { code: 'NOT_FOUND', message: 'No matching policy', requestId: request.id } });
        }
        // A service caller has no user id of its own, so the requester is
        // whatever the caller named and nothing is invented when it names none.
        const data = await requests.createRequest(
          tenantId,
          policyId,
          body.module,
          body.recordId,
          body.requestedBy ?? 'system',
          body.data
        );
        if (!data) {
          return reply
            .code(404)
            .send({ success: false, error: { code: 'NOT_FOUND', message: 'Policy not found', requestId: request.id } });
        }
        return reply.code(201).send({ success: true, data });
      });
    },
    { prefix: '/api/v1' }
  );
}
