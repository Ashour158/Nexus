import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { TicketsService } from '../services/tickets.service.js';

const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
const SUPPORT_LEVELS = ['BASIC', 'STANDARD', 'PREMIUM'] as const;

const Id = z.object({ id: z.string().min(1) });

const CreateBody = z.object({
  name: z.string().min(1),
  priority: z.enum(PRIORITIES).nullable().optional(),
  supportLevel: z.enum(SUPPORT_LEVELS).nullable().optional(),
  firstResponseMins: z.number().int().positive().max(100800),
  resolutionMins: z.number().int().positive().max(100800),
  timeZone: z.string().min(1).max(80).refine(timeZone => {
    try { new Intl.DateTimeFormat('en', { timeZone }); return true; } catch { return false; }
  }, 'Unknown time zone').optional(),
  workingDays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  holidays: z.array(z.string().date()).max(366).optional(),
  businessHoursOnly: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  active: z.boolean().optional(),
});

const PatchBody = CreateBody.partial();

function ctx(request: FastifyRequest) {
  const { tenantId, sub } = (request as unknown as { user: { tenantId: string; sub: string } }).user;
  return { tenantId, ownerId: sub };
}

export async function registerSlaRoutes(app: FastifyInstance, tickets: TicketsService) {
  const R = PERMISSIONS.TICKETS;

  app.get('/api/v1/sla-policies', { preHandler: requirePermission(R.READ) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    return reply.send({ success: true, data: await tickets.listPolicies(tenantId) });
  });

  // Work on tickets never implies permission to set organization-wide targets.
  app.post('/api/v1/sla-policies', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    const body = CreateBody.parse(request.body);
    const data = await tickets.createPolicy(tenantId, { ...body, ownerId: ctx(request).ownerId });
    return reply.code(201).send({ success: true, data });
  });

  app.patch('/api/v1/sla-policies/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    const { id } = Id.parse(request.params);
    const body = PatchBody.parse(request.body);
    const data = await tickets.updatePolicy(tenantId, id, { ...body, ownerId: ctx(request).ownerId });
    if (!data) {
      return reply
        .code(404)
        .send({ success: false, error: { code: 'NOT_FOUND', message: 'SLA policy not found', requestId: request.id } });
    }
    return reply.send({ success: true, data });
  });

  app.delete('/api/v1/sla-policies/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const { tenantId } = ctx(request);
    const { id } = Id.parse(request.params);
    const ok = await tickets.deletePolicy(tenantId, id);
    if (!ok) {
      return reply
        .code(404)
        .send({ success: false, error: { code: 'NOT_FOUND', message: 'SLA policy not found', requestId: request.id } });
    }
    return reply.send({ success: true, data: { id, deleted: true } });
  });
}
