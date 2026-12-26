import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { createAttributionService } from '../services/attribution.service.js';
import { Expense, Reversal } from '../services/spend.js';

const Id = z.object({ id: z.string().min(1) });
const RecordBody = z.object({
  dealId: z.string().min(1),
  contactId: z.string().optional(),
  amount: z.union([z.number(), z.string()]),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  model: z.string().optional(),
  source: z.string().optional(),
});
const ModelQuery = z.object({ model: z.enum(['last', 'first', 'linear']).default('last') });
const PageQuery = ModelQuery.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const tenantOf = (request: unknown) => (request as { user: { tenantId: string } }).user.tenantId;

export async function registerAttributionRoutes(
  app: FastifyInstance,
  attribution: ReturnType<typeof createAttributionService>
) {
  app.post('/api/v1/campaigns/:id/expenses', {
    preHandler: [requirePermission(PERMISSIONS.CAMPAIGNS.READ), requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE)],
  }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const { sub } = (request as unknown as {user:{ sub:string }}).user;
    const body = z.union([Expense, Reversal]).parse(request.body);
    const data = await attribution.postExpense(tenantOf(request), id, sub, body);
    return reply.code(data.repeated ? 200 : 201).send({ success:true, data });
  });

  app.post('/api/v1/campaigns/:id/attribution', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const body = RecordBody.parse(request.body);
    const data = await attribution.record(tenantOf(request), { campaignId: id, ...body });
    return reply.code(201).send({ success: true, data });
  });

  app.get('/api/v1/campaigns/:id/attribution', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const q = PageQuery.parse(request.query);
    const data = await attribution.list(tenantOf(request), id, q.page, q.limit, q.model);
    return reply.send({ success: true, data: data.items, pagination: data.pagination });
  });

  app.get('/api/v1/campaigns/:id/attribution/summary', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const data = await attribution.summary(tenantOf(request), id, ModelQuery.parse(request.query).model);
    return reply.send({ success: true, data });
  });

  app.get('/api/v1/attribution/summary', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const query = ModelQuery.extend({ view: z.enum(['rows', 'portfolio']).default('rows') }).parse(request.query);
    const report = await attribution.summaryAll(tenantOf(request), query.model);
    return reply.send({ success: true, data: query.view === 'portfolio' ? report : report.rows });
  });
}
