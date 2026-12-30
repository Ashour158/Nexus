import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { createJourneysService } from '../services/journeys.service.js';

const Id = z.object({ id: z.string().min(1) });
const CreateBody = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  campaignId: z.string().min(1),
  workflowJourneyId: z.string().min(1),
  segmentId: z.string().min(1).optional(),
});
const PageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const StatusBody = z.object({ status: z.enum(['ACTIVE', 'PAUSED', 'ARCHIVED']) });

const tenantOf = (request: unknown) => (request as { user: { tenantId: string } }).user.tenantId;

export async function registerJourneysRoutes(
  app: FastifyInstance,
  journeys: ReturnType<typeof createJourneysService>
) {
  app.get('/api/v1/marketing/journeys', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const q = PageQuery.parse(request.query);
    const data = await journeys.list(tenantOf(request), q.page, q.limit);
    return reply.send({ success: true, data: data.items, pagination: data.pagination });
  });

  app.post('/api/v1/marketing/journeys', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.CREATE) }, async (request, reply) => {
    const body = CreateBody.parse(request.body);
    const data = await journeys.create(tenantOf(request), body);
    return reply.code(201).send({ success: true, data });
  });

  app.get('/api/v1/marketing/journeys/:id', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const data = await journeys.get(tenantOf(request), id);
    return reply.send({ success: true, data });
  });

  app.post('/api/v1/marketing/journeys/:id/launch', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const { evaluatedAt } = z.object({ evaluatedAt: z.string().datetime().optional() }).parse(request.body ?? {});
    const data = await journeys.launch(tenantOf(request), id, evaluatedAt);
    return reply.send({ success: true, data });
  });

  app.get('/api/v1/marketing/journeys/:id/enrollments', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const q = PageQuery.parse(request.query);
    const data = await journeys.enrollments(tenantOf(request), id, q.page, q.limit);
    return reply.send({ success: true, data: data.items, pagination: data.pagination });
  });

  app.post('/api/v1/marketing/journeys/:id/refresh', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const data = await journeys.refresh(tenantOf(request), id);
    return reply.send({ success: true, data });
  });

  app.post('/api/v1/marketing/journeys/:id/status', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) }, async (request, reply) => {
    const { id } = Id.parse(request.params);
    const body = StatusBody.parse(request.body);
    const data = await journeys.setStatus(tenantOf(request), id, body.status);
    return reply.send({ success: true, data });
  });
}
