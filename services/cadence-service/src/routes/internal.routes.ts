import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { createEnrollmentsService } from '../services/enrollments.service.js';
import { runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';

import { replySignal } from '../services/signals.js';

const ReplySignalBody = replySignal.extend({ tenantId: z.string().min(1) });

const AutoEnrollBody = z.object({
  tenantId: z.string().min(1),
  trigger: z.string().min(1),
  entity: z.object({
    objectType: z.enum(['CONTACT', 'LEAD']),
    objectId: z.string().min(1),
    ownerId: z.string().min(1),
  }),
});

export async function registerInternalRoutes(
  app: FastifyInstance,
  enrollments: ReturnType<typeof createEnrollmentsService>
): Promise<void> {
  await app.register(
    async (r) => {
      r.get('/internal/cadence/executions/:id/eligible', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) return reply.code(401).send();
        const tenantId = z.string().min(1).parse(request.headers['x-tenant-id']);
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const data = await runInTenantScope({ tenantId }, () => enrollments.eligible(tenantId, id));
        return reply.send({ success: true, data });
      });
      r.post('/internal/cadence/reply-signal', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply
            .code(401)
            .send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const body = ReplySignalBody.parse(request.body);
        if (request.headers['x-tenant-id'] && request.headers['x-tenant-id'] !== body.tenantId) {
          return reply.code(403).send({ success: false, error: 'Tenant mismatch' });
        }
        const exited = await runInTenantScope({ tenantId: body.tenantId }, () =>
          enrollments.exitOnReply(body.tenantId, body)
        );
        return reply.send({ success: true, data: { exited } });
      });

      /**
       * Rule-based auto-enroll hook. crm-service calls this on lead/contact
       * create (or any trigger) so matching cadences auto-enroll the entity.
       * Guarded by x-service-token; idempotent per (cadence, object).
       */
      r.post('/internal/cadence/auto-enroll', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply
            .code(401)
            .send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const parsed = AutoEnrollBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ success: false, error: { code: 'BAD_REQUEST', message: 'Invalid body', details: parsed.error.flatten() } });
        }
        const data = await runInTenantScope({ tenantId: parsed.data.tenantId }, () =>
          enrollments.autoEnroll(parsed.data.tenantId, parsed.data.trigger, parsed.data.entity)
        );
        return reply.send({ success: true, data });
      });
    },
    { prefix: '/api/v1' }
  );
}
