import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import type { createEnrollmentsService } from '../services/enrollments.service.js';

const ListQuery = z.object({
  cadenceId: z.string().cuid().optional(),
  objectId: z.string().optional(),
  status: z.enum(['ACTIVE', 'PAUSED', 'COMPLETED', 'EXITED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const Create = z.object({
  cadenceId: z.string().cuid(),
  objectType: z.enum(['CONTACT', 'LEAD']),
  objectId: z.string().min(1),
  ownerId: z.string().cuid(),
  restartFrom: z.string().datetime().optional(),
});
const ExitBody = z.object({ reason: z.string().min(1) });
const Id = z.object({ id: z.string().cuid() });
const EnrollByCadence = z.object({
  objectType: z.enum(['CONTACT', 'LEAD']),
  objectId: z.string().min(1),
  ownerId: z.string().cuid(),
  restartFrom: z.string().datetime().optional(),
});

async function verifyRecipient(authorization: string | undefined, tenantId: string, input: z.infer<typeof EnrollByCadence>) {
  if (!authorization || !z.string().cuid().safeParse(input.objectId).success) {
    throw new ValidationError('Select an accessible lead or contact.');
  }
  const base = (process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001').replace(/\/$/, '');
  const path = input.objectType === 'CONTACT' ? 'contacts' : 'leads';
  const response = await fetch(base + '/api/v1/' + path + '/' + encodeURIComponent(input.objectId), {
    headers: { authorization, 'x-tenant-id': tenantId }, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const record = response.ok ? (await response.json() as {data?: {id?:string}}).data : null;
  if (!record || record.id !== input.objectId) throw new ValidationError('Lead or contact not found or unavailable.');
}

export async function registerEnrollmentsRoutes(
  app: FastifyInstance,
  enrollments: ReturnType<typeof createEnrollmentsService>
) {
  app.get('/api/v1/enrollments', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const q = ListQuery.parse(request.query);
    const data = await enrollments.listEnrollments(
      tenantId,
      q.cadenceId,
      q.objectId,
      q.status,
      q.page,
      q.limit
    );
    return reply.send({ success: true, data });
  });

  app.post('/api/v1/enrollments', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const body = Create.parse(request.body);
    await verifyRecipient(request.headers.authorization, tenantId, body);
    const data = await enrollments.enroll(
      tenantId,
      body.cadenceId,
      body.objectType,
      body.objectId,
      body.ownerId, body.restartFrom
    );
    return reply.code(201).send({ success: true, data });
  });

  app.post('/api/v1/enrollments/:id/pause', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    const data = await enrollments.pauseEnrollment(tenantId, id);
    return reply.send({ success: true, data });
  });

  app.post('/api/v1/enrollments/:id/resume', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    const data = await enrollments.resumeEnrollment(tenantId, id);
    return reply.send({ success: true, data });
  });

  app.post('/api/v1/enrollments/:id/exit', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    const body = ExitBody.parse(request.body);
    const data = await enrollments.exitEnrollment(tenantId, id, body.reason);
    return reply.send({ success: true, data });
  });

  // Force the enrollment's next pending step to run on the next poller tick.
  app.post('/api/v1/enrollments/:id/advance', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    const data = await enrollments.advanceEnrollment(tenantId, id);
    return reply.send({ success: true, data });
  });

  // Manual enroll shortcut: POST /cadences/:id/enroll (cadence id in the path).
  app.post('/api/v1/cadences/:id/enroll', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = Id.parse(request.params);
    const body = EnrollByCadence.parse(request.body);
    await verifyRecipient(request.headers.authorization, tenantId, body);
    const data = await enrollments.enroll(tenantId, id, body.objectType, body.objectId, body.ownerId, body.restartFrom);
    return reply.code(201).send({ success: true, data });
  });
}
