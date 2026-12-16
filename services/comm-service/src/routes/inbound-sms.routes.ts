import type { FastifyInstance } from 'fastify';
import { runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import { z } from 'zod';
import { resolveInboundSender } from '../lib/crm-client.js';

const sender = z.object({ from: z.string().trim().min(1).max(128) }).strict();

// Provider gateways authenticate the original SMS before forwarding its sender.
// This internal route accepts only the mesh token and a bound tenant header.
export async function registerInboundSmsRoutes(app: FastifyInstance) {
  await app.register(async routes => {
    routes.post('/internal/sms/resolve-sender', async (req, reply) => {
      if (!verifyInternalServiceToken(req.headers['x-service-token'])) {
        return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED' } });
      }
      const tenantId = req.headers['x-tenant-id'];
      const body = sender.safeParse(req.body);
      if (typeof tenantId !== 'string' || !tenantId.trim() || !body.success) {
        return reply.code(400).send({ success: false, error: { code: 'INVALID_SENDER_CONTEXT' } });
      }
      const data = await runInTenantScope({ tenantId }, () => resolveInboundSender(tenantId, body.data.from, 'SMS'));
      if (data.outcome === 'unavailable') return reply.code(503).send({ success: false, error: { code: 'CRM_UNAVAILABLE' } });
      if (data.outcome === 'invalid') return reply.code(422).send({ success: false, error: { code: 'INVALID_NUMBER' } });
      return reply.send({ success: true, data });
    });
  }, { prefix: '/api/v1' });
}
