import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import type { createOutboxService } from '../services/outbox.service.js';

const cadence = z.object({
  executionId: z.string().cuid(), entityType: z.enum(['CONTACT', 'LEAD']), entityId: z.string().min(1),
}).optional();

const reportRun = z.string().regex(/^(saved|definition|bi):[a-zA-Z0-9_-]{1,128}:[0-9]{1,15}$/);
const BroadcastBody = z.object({
  tenantId: z.string().min(1), cadence,
  recipients: z.array(z.string().email()).min(1),
  subject: z.string().min(1), reportRun: reportRun.optional(),
  htmlBody: z.string().min(1),
});

const SmsBroadcastBody = z.object({
  tenantId: z.string().min(1), cadence,
  recipients: z.array(z.string().min(1)).min(1),
  body: z.string().min(1),
});

export async function registerInternalOutboxRoutes(
  app: FastifyInstance,
  outbox: ReturnType<typeof createOutboxService>
): Promise<void> {
  await app.register(
    async (r) => {
      const handleCadence = (operation: 'cadence-receipts' | 'cadence-outcome') =>
        async (request: FastifyRequest, reply: FastifyReply) => {
          if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
            return reply.code(401).send({ success: false });
          }
          const tenantId = request.headers['x-tenant-id'];
          if (!tenantId || typeof tenantId !== 'string') return reply.code(400).send({ success: false });
          return runInTenantScope({ tenantId }, async () => {
            if (operation === 'cadence-receipts') {
              const body = z.object({ executionIds: z.array(z.string().cuid()).min(1).max(200) }).safeParse(request.body);
              if (!body.success) return reply.code(400).send({ success: false });
              return { success: true, data: await outbox.cadenceReceipts(tenantId, body.data.executionIds) };
            }
            const body = z.object({ executionId: z.string().cuid(), status: z.enum(['BOUNCED', 'DELIVERED']),
              reference: z.string().trim().min(1).max(200) }).safeParse(request.body);
            if (!body.success) return reply.code(400).send({ success: false });
            const { executionId, status, reference } = body.data;
            return { success: true, data: await outbox.cadenceOutcome(tenantId, executionId, status, reference) };
          });
        };
      r.post('/internal/outbox/cadence-receipts', handleCadence('cadence-receipts'));
      r.post('/internal/outbox/cadence-outcome', handleCadence('cadence-outcome'));

      r.post('/internal/outbox/report-receipts', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false });
        }
        const tenantId = request.headers['x-tenant-id'];
        const body = z.object({ runs: z.array(reportRun).min(1).max(500) }).strict().safeParse(request.body);
        if (typeof tenantId !== 'string' || !tenantId.trim() || !body.success) {
          return reply.code(400).send({ success: false });
        }
        return runInTenantScope({ tenantId }, async () => ({
          success: true, data: await outbox.reportReceipts(tenantId, body.data.runs),
        }));
      });

      r.post('/internal/outbox/email-broadcast', async (request, reply) => {
        // The shared verifier, not a local comparison: it accepts the current token and
        // INTERNAL_SERVICE_TOKEN_PREVIOUS, so this route keeps working through a rotation
        // window instead of 401ing while the rest of the mesh accepts both.
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const body = BroadcastBody.parse(request.body);
        if (body.reportRun && (body.cadence || request.headers['x-tenant-id'] !== body.tenantId || body.recipients.length > 100)) {
          return reply.code(400).send({ success: false });
        }
        // Bind the tenant the body names. The token check above authenticates the
        // CALLER; it does not put a tenant in scope, and the tenant-scoped client
        // refuses a query with none - which is what these two routes did to every
        // cadence email and SMS step since the client changed: a 500, on a route
        // that was answering 401 correctly.
        if ((request.headers['x-tenant-id'] && request.headers['x-tenant-id'] !== body.tenantId)
          || (body.cadence && body.recipients.length !== 1)) return reply.code(400).send({ success: false });
        await runInTenantScope({ tenantId: body.tenantId }, async () => {
          for (const to of body.recipients) {
            await outbox.queueEmail(body.tenantId, {
              to, ...body.cadence,
              ...(body.reportRun && { entityType: 'REPORT_RUN', entityId: body.reportRun }),
              subject: body.subject,
              htmlBody: body.htmlBody,
            });
          }
        });
        return reply.send({ success: true, data: { queued: body.recipients.length } });
      });

      // SMS broadcast — the path cadence SMS steps use. Queues each recipient
      // through the same outbox as email; the outbox poller delivers via the
      // Twilio SMS channel (env-gated — no creds ⇒ the send fails loudly and the
      // row is marked FAILED, never a silent skip).
      r.post('/internal/outbox/sms-broadcast', async (request, reply) => {
        // Same verifier as the email broadcast above: previous token accepted, so a
        // cadence SMS step does not fail in the middle of a rotation.
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const b = SmsBroadcastBody.parse(request.body);
        if ((request.headers['x-tenant-id'] && request.headers['x-tenant-id'] !== b.tenantId)
          || (b.cadence && b.recipients.length !== 1)) return reply.code(400).send({ success: false });
        await runInTenantScope({ tenantId: b.tenantId }, async () => {
          for (const to of b.recipients) {
            await outbox.queueSms(b.tenantId, { to, body: b.body, ...b.cadence });
          }
        });
        return reply.send({ success: true, data: { queued: b.recipients.length } });
      });
    },
    { prefix: '/api/v1' }
  );
}
