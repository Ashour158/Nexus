import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import type { createOutboxService } from '../services/outbox.service.js';

const BroadcastBody = z.object({
  tenantId: z.string().min(1),
  recipients: z.array(z.string().email()).min(1),
  subject: z.string().min(1),
  htmlBody: z.string().min(1),
});

const SmsBroadcastBody = z.object({
  tenantId: z.string().min(1),
  recipients: z.array(z.string().min(1)).min(1),
  body: z.string().min(1),
});

export async function registerInternalOutboxRoutes(
  app: FastifyInstance,
  outbox: ReturnType<typeof createOutboxService>
): Promise<void> {
  await app.register(
    async (r) => {
      r.post('/internal/outbox/email-broadcast', async (request, reply) => {
        // The shared verifier, not a local comparison: it accepts the current token and
        // INTERNAL_SERVICE_TOKEN_PREVIOUS, so this route keeps working through a rotation
        // window instead of 401ing while the rest of the mesh accepts both.
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const body = BroadcastBody.parse(request.body);
        // Bind the tenant the body names. The token check above authenticates the
        // CALLER; it does not put a tenant in scope, and the tenant-scoped client
        // refuses a query with none - which is what these two routes did to every
        // cadence email and SMS step since the client changed: a 500, on a route
        // that was answering 401 correctly.
        await runInTenantScope({ tenantId: body.tenantId }, async () => {
          for (const to of body.recipients) {
            await outbox.queueEmail(body.tenantId, {
              to,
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
        await runInTenantScope({ tenantId: b.tenantId }, async () => {
          for (const to of b.recipients) {
            await outbox.queueSms(b.tenantId, { to, body: b.body });
          }
        });
        return reply.send({ success: true, data: { queued: b.recipients.length } });
      });
    },
    { prefix: '/api/v1' }
  );
}
