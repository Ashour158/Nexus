import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NexusError, runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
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
 *
 * WHY EVERY HANDLER BELOW BINDS THE TENANT BY HAND. approval-service's Prisma
 * client is tenant-scoped and refuses a query with no tenant in scope
 * (src/prisma.ts, createTenantScopedClient with onMissingTenant 'throw'). The
 * bootstrap's end-user preHandler binds from `request.user`, which a
 * service-token caller does not have, and the internal branch of that hook
 * (packages/service-utils/src/server.ts:429-446) writes the tenant into
 * `request.requestContext` - a different AsyncLocalStorage from the one the
 * scoped client reads. So a service caller arrives with no tenant bound and
 * every query here answered 500. `runInTenantScope` binds the scope the client
 * actually reads, once the service token and the tenant header have both been
 * checked, which is the same shape comm-service and portal-service use for the
 * paths where the tenant comes from the request rather than from a JWT.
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
  data: z.record(z.string(), z.unknown()).default({}),
});

function verifyServiceToken(req: FastifyRequest): boolean {
  return verifyInternalServiceToken(req.headers['x-service-token']);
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
        const data = await runInTenantScope({ tenantId }, () =>
          requests.listRequests(tenantId, q.module, q.recordId, q.status, q.page, q.limit)
        );
        return reply.send({ success: true, data });
      });

      r.post('/internal/approval/requests', async (request, reply) => {
        if (!verifyServiceToken(request)) throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        const tenantId = tenantIdFromHeader(request);
        if (!tenantId) throw new NexusError('BAD_REQUEST', 'x-tenant-id is required', 400);
        const body = CreateSchema.parse(request.body ?? {});
        // A service caller has no user id of its own, so the requester is
        // whatever the caller named and nothing is invented when it names none.
        const outcome = await runInTenantScope({ tenantId }, async () => {
          const policyId =
            body.policyId ?? (await policies.findMatchingPolicy(tenantId, body.module, body.data))?.id ??
            (body.requestedBy ? (await policies.quotePolicy(tenantId, body.module))?.id : undefined);
          if (!policyId) return { kind: 'no-matching-policy' as const };
          const data = await requests.createRequest(
            tenantId,
            policyId,
            body.module,
            body.recordId,
            body.requestedBy ?? 'system',
            body.data
          );
          return data ? { kind: 'created' as const, data } : { kind: 'no-policy' as const };
        });
        if (outcome.kind === 'no-matching-policy') {
          return reply
            .code(404)
            .send({ success: false, error: { code: 'NOT_FOUND', message: 'No matching policy', requestId: request.id } });
        }
        if (outcome.kind === 'no-policy') {
          return reply
            .code(404)
            .send({ success: false, error: { code: 'NOT_FOUND', message: 'Policy not found', requestId: request.id } });
        }
        return reply.code(201).send({ success: true, data: outcome.data });
      });
    },
    { prefix: '/api/v1' }
  );
}
