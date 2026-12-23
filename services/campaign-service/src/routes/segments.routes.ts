import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { createSegmentsService } from '../services/segments.service.js';

const Id = z.object({ id: z.string().min(1) });
const Condition = z.object({
  field: z.string().min(1),
  operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'in', 'exists', 'is_empty']),
  value: z.unknown().optional(),
});
const Definition = z.object({
  module: z.enum(['lead', 'contact', 'account', 'deal']),
  match: z.enum(['ALL', 'ANY', 'all', 'any']).optional(),
  conditions: z.array(Condition).min(1),
});
const CreateBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  definition: Definition,
});
const UpdateBody = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  definition: Definition.optional(),
});
const ListQuery = z.object({
  module: z.enum(['lead', 'contact', 'account', 'deal']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const PageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const AttachBody = z.object({ campaignId: z.string().min(1) });

const tenantOf = (request: unknown) => (request as { user: { tenantId: string } }).user.tenantId;
const userOf = (request: unknown) => (request as { user: { sub: string } }).user.sub;

export async function registerSegmentsRoutes(
  app: FastifyInstance,
  segments: ReturnType<typeof createSegmentsService>
) {
  app.get('/api/v1/segments', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const q = ListQuery.parse(request.query);
    const data = await segments.list(tenantOf(request), q);
    return reply.send({ success: true, data: data.items, pagination: data.pagination });
  });

  app.post('/api/v1/segments', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.CREATE) }, async (request, reply) => {
    const body = CreateBody.parse(request.body);
    const data = await segments.create(tenantOf(request), { ...body, ownerId: userOf(request) });
    return reply.code(201).send({ success: true, data });
  });

  // Preview before saving: what would this definition select, right now?
  app.post('/api/v1/segments/preview', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const body = Definition.parse(request.body);
    const data = await segments.preview(tenantOf(request), body);
    return reply.send({ success: true, data });
  });

  app.get('/api/v1/segments/:id', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const data = await segments.get(tenantOf(request), id);
    return reply.send({ success: true, data });
  });

  app.patch('/api/v1/segments/:id', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const body = UpdateBody.parse(request.body);
    const data = await segments.update(tenantOf(request), id, body);
    return reply.send({ success: true, data });
  });

  app.delete('/api/v1/segments/:id', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.DELETE) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const data = await segments.softDelete(tenantOf(request), id);
    return reply.send({ success: true, data });
  });

  // Run the saved query and store what it selected.
  app.post('/api/v1/segments/:id/evaluate', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const data = await segments.evaluate(tenantOf(request), id);
    return reply.send({ success: true, data });
  });

  app.get('/api/v1/segments/:id/members', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const q = PageQuery.parse(request.query);
    const data = await segments.members(tenantOf(request), id, q.page, q.limit);
    return reply.send({ success: true, data: data.items, pagination: data.pagination });
  });

  app.get('/api/v1/segments/:id/evaluations', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const q = PageQuery.parse(request.query);
    const data = await segments.evaluations(tenantOf(request), id, q.limit);
    return reply.send({ success: true, data });
  });

  // Hand the segment's current members to a campaign.
  app.post('/api/v1/segments/:id/attach', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const body = AttachBody.parse(request.body);
    const data = await segments.attachToCampaign(tenantOf(request), body.campaignId, id);
    return reply.send({ success: true, data });
  });
}
