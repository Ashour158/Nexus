import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { NexusProducer } from '@nexus/kafka';
import type { ApprovalPrisma } from '../prisma.js';
import { createPoliciesService } from '../services/policies.service.js';
import { createRequestsService } from '../services/requests.service.js';

/**
 * Internal (service-to-service) approval routes.
 *
 * Why these exist: finance-service (discount gate, approval matrix, discount
 * requests) and workflow-service (APPROVAL_REQUEST node) used to open approval
 * requests by sending `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}` to the
 * end-user route below. That credential is a shared mesh secret, not a JWT, so
 * the global preHandler in @nexus/service-utils answered 401 and each caller
 * read the 401 as "no approval exists". A discounted quote was held as
 * "awaiting approval" with no request any approver could ever act on.
 *
 * Contract, identical to the other mesh routes:
 *   - `x-service-token` must equal INTERNAL_SERVICE_TOKEN. Unset means fail
 *     closed, never "open to the network".
 *   - `x-tenant-id` is required: the route acts for exactly one tenant, and the
 *     tenant is taken from that header rather than from the body so it lines up
 *     with the tenant context the shared bootstrap seeds for internal routes.
 *   - the requesting user is an explicit body field (`requestedBy`). It is never
 *     inferred from a header — a header is caller-controlled and would let a
 *     service attribute a discount to anyone — and no user identity is minted to
 *     satisfy requirePermission. The caller states who asked and owns that.
 */
function verifyServiceToken(req: FastifyRequest): boolean {
  const expected = process.env.INTERNAL_SERVICE_TOKEN;
  if (!expected) return false;
  const provided = req.headers['x-service-token'];
  return typeof provided === 'string' && provided === expected;
}

function tenantIdFromRequest(req: FastifyRequest): string | null {
  const raw = req.headers['x-tenant-id'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

const CreateSchema = z.object({
  policyId: z.string().min(1).optional(),
  module: z.string().min(1),
  recordId: z.string().min(1),
  requestedBy: z.string().min(1),
  data: z.record(z.unknown()).default({}),
});

const ListQuerySchema = z.object({
  module: z.string().min(1).optional(),
  recordId: z.string().min(1).optional(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'ESCALATED', 'CANCELLED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

function unauthorized(req: FastifyRequest, reply: FastifyReply) {
  return reply.code(401).send({
    success: false,
    error: { code: 'UNAUTHORIZED', message: 'Valid x-service-token required', requestId: req.id },
  });
}

export async function registerInternalApprovalRoutes(
  app: FastifyInstance,
  prisma: ApprovalPrisma,
  producer: NexusProducer
): Promise<void> {
  const policies = createPoliciesService(prisma);
  const requests = createRequestsService(prisma, producer);

  app.post('/api/v1/internal/approval/requests', async (request, reply) => {
    if (!verifyServiceToken(request)) return unauthorized(request, reply);
    const tenantId = tenantIdFromRequest(request);
    if (!tenantId) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'MISSING_X_TENANT_ID',
          message: 'Missing X-Tenant-Id header',
          requestId: request.id,
        },
      });
    }

    const body = CreateSchema.parse(request.body ?? {});
    const policyId =
      body.policyId ??
      (await policies.findMatchingPolicy(tenantId, body.module, body.data))?.id;
    if (!policyId) {
      return reply.code(404).send({
        success: false,
        error: {
          code: 'NO_MATCHING_POLICY',
          message: `No active approval policy matches module "${body.module}" for this tenant`,
          requestId: request.id,
        },
      });
    }

    const data = await requests.createRequest(
      tenantId,
      policyId,
      body.module,
      body.recordId,
      body.requestedBy,
      body.data
    );
    if (!data) {
      return reply.code(404).send({
        success: false,
        error: { code: 'POLICY_NOT_FOUND', message: 'Policy not found', requestId: request.id },
      });
    }
    return reply.code(201).send({ success: true, data });
  });

  app.get('/api/v1/internal/approval/requests', async (request, reply) => {
    if (!verifyServiceToken(request)) return unauthorized(request, reply);
    const tenantId = tenantIdFromRequest(request);
    if (!tenantId) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'MISSING_X_TENANT_ID',
          message: 'Missing X-Tenant-Id header',
          requestId: request.id,
        },
      });
    }

    const q = ListQuerySchema.parse(request.query ?? {});
    const data = await requests.listRequests(
      tenantId,
      q.module,
      q.recordId,
      q.status,
      q.page,
      q.limit
    );
    // Same envelope as the end-user route so a caller reads one shape whichever
    // transport it uses.
    return reply.send({ success: true, data });
  });
}
