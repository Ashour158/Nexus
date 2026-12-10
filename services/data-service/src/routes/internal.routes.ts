import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NexusError } from '@nexus/service-utils';
import type { DataPrisma } from '../prisma.js';
import { createRecycleService } from '../services/recycle.service.js';

/**
 * Internal recycle surface for other services in the mesh.
 *
 * crm-service archives accounts, contacts, deals and leads in its own database
 * and then files the record in the recycle bin through `POST /api/v1/recycle` -
 * a user route, called with `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}`.
 * That credential is a shared secret, not a JWT, so every call was 401'd and
 * every caller swallowed the failure. Archiving looked like it worked, the
 * record left the list, and the Recycle Bin stayed empty.
 *
 * Contract, identical to the rest of the internal surface: `x-service-token`
 * must match INTERNAL_SERVICE_TOKEN (fail closed when it is unset), the tenant
 * comes from `x-tenant-id` and is required - never from the body, because a bin
 * row filed under the wrong tenant is a record the right tenant can never
 * recover - and there is no `requirePermission` here because a service caller
 * has no user. The permission checks on the user route stay exactly where they
 * are.
 */

const CreateRecycleItemSchema = z.object({
  module: z.string().min(1),
  recordId: z.string().min(1),
  recordSnapshot: z.record(z.unknown()),
  deletedBy: z.string().min(1),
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

export async function registerInternalDataRoutes(app: FastifyInstance, prisma: DataPrisma): Promise<void> {
  const service = createRecycleService(prisma);

  await app.register(
    async (r) => {
      r.post('/internal/recycle', async (request, reply) => {
        if (!verifyServiceToken(request)) throw new NexusError('UNAUTHORIZED', 'invalid service token', 401);
        const tenantId = tenantIdFromHeader(request);
        if (!tenantId) throw new NexusError('BAD_REQUEST', 'x-tenant-id is required', 400);
        const body = CreateRecycleItemSchema.parse(request.body ?? {});
        const item = await service.softDelete(
          tenantId,
          body.module,
          body.recordId,
          body.recordSnapshot,
          body.deletedBy
        );
        return reply.code(201).send({ success: true, data: item });
      });
    },
    { prefix: '/api/v1' }
  );
}
