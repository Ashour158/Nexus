/**
 * CommandCenter journey routes — mounted under /api/v1/command-center to stay
 * clear of the existing marketing /journeys namespace. Permission-guarded with
 * the WORKFLOWS scopes and tenant-scoped via the JWT tenantId.
 */
import { patchSchema } from '@nexus/validation';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { NexusProducer } from '@nexus/kafka';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, ValidationError, requirePermission } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import { createCommandJourneysService, ENTITY_TYPES } from '../services/command-journeys.service.js';

function assertCampaign(journey: { entityType: string; entryTrigger: unknown }) {
  if (journey.entityType !== 'contact' || (journey.entryTrigger as { event?: string })?.event !== 'campaign.enrolled') {
    throw new ValidationError('Select a contact journey enabled for campaigns.');
  }
}

export async function visibleRecord(authorization: string | undefined, tenantId: string, type: string, id: string) {
  if (!authorization || !z.string().max(160).cuid().safeParse(id).success || !ENTITY_TYPES.some(t => t === type)) {
    throw new ValidationError('Select an accessible CRM record.');
  }
  const base = (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/$/, '');
  const response = await fetch(base + '/api/v1/' + type + 's/' + encodeURIComponent(id), {
    headers: { authorization, 'x-tenant-id': tenantId }, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const record = response.ok ? ((await response.json()) as { data?: Record<string, unknown> }).data : undefined;
  if (!record || record.id !== id) throw new ValidationError('Record not found or unavailable to you.');
  return { entityType: type, entityId: id, ownerId: record.ownerId, email: record.email,
    gdprConsent: record.gdprConsent, doNotEmail: record.doNotEmail };
}

const IdParamSchema = z.object({ id: z.string().cuid() });
const ListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const CreateSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  entityType: z.enum(ENTITY_TYPES),
  entryTrigger: z.record(z.string(), z.unknown()).default({}),
  steps: z.array(z.unknown()).default([]),
  exitCriteria: z.record(z.string(), z.unknown()).nullable().optional(),
});

const UpdateSchema = patchSchema(CreateSchema).extend({
  status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
});

const EnrollSchema = z.object({
  entityType: z.enum(ENTITY_TYPES).optional(),
  entityId: z.string().min(1),
  context: z.record(z.string(), z.unknown()).optional(),
});

export async function registerCommandJourneysRoutes(
  app: FastifyInstance,
  prisma: WorkflowPrisma,
  producer: NexusProducer
): Promise<void> {
  const journeys = createCommandJourneysService(prisma, producer);

  await app.register(
    async (r) => {
      r.get(
        '/journeys',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const parsed = ListQuerySchema.safeParse(request.query);
          if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const result = await journeys.listJourneys(jwt.tenantId, parsed.data.page, parsed.data.limit);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/journeys',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.CREATE) },
        async (request, reply) => {
          const parsed = CreateSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const row = await journeys.createJourney(jwt.tenantId, parsed.data);
          return reply.code(201).send({ success: true, data: row });
        }
      );

      r.get(
        '/journeys/:id',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          const row = await journeys.getJourneyOrThrow(jwt.tenantId, id);
          return reply.send({ success: true, data: row });
        }
      );

      r.patch(
        '/journeys/:id',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const parsed = UpdateSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const row = await journeys.updateJourney(jwt.tenantId, id, parsed.data);
          return reply.send({ success: true, data: row });
        }
      );

      r.post(
        '/journeys/:id/activate',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          const row = await journeys.activateJourney(jwt.tenantId, id);
          return reply.send({ success: true, data: row });
        }
      );

      r.post(
        '/journeys/:id/archive',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          const row = await journeys.archiveJourney(jwt.tenantId, id);
          return reply.send({ success: true, data: row });
        }
      );

      r.delete(
        '/journeys/:id',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.DELETE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          await journeys.deleteJourney(jwt.tenantId, id);
          return reply.send({ success: true, data: { deleted: true } });
        }
      );

      // ── Enrollments ──────────────────────────────────────────────────────
      r.get(
        '/journeys/:id/enrollments',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const parsed = ListQuerySchema.safeParse(request.query);
          if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const result = await journeys.listEnrollments(jwt.tenantId, id, parsed.data.page, parsed.data.limit);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/journeys/:id/enroll',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.EXECUTE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const parsed = EnrollSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const journey = await journeys.getJourneyOrThrow(jwt.tenantId, id);
          const context = await visibleRecord(request.headers.authorization, jwt.tenantId, journey.entityType, parsed.data.entityId);
          const row = await journeys.enroll(
            jwt.tenantId,
            id,
            parsed.data.entityType ?? journey.entityType,
            parsed.data.entityId,
            { ...parsed.data.context, ...context }
          );
          return reply.code(201).send({ success: true, data: row });
        }
      );

      // Campaign readers receive opaque enrollment IDs and state only, never the CRM context.
      r.get('/journeys/:id/campaign-enrollments', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const { page, limit } = ListQuerySchema.parse(request.query);
          const { tenantId } = request.user as JwtPayload;
          assertCampaign(await journeys.getJourneyOrThrow(tenantId, id));
          const { items, total } = await journeys.listEnrollments(tenantId, id, page, limit);
          return reply.send({ success: true, data: { total, items: items.map(row => ({ id: row.id, status: row.status })) } });
        });

      r.post('/journeys/:id/campaign-enroll', { preHandler: requirePermission(PERMISSIONS.CAMPAIGNS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const { entityId } = EnrollSchema.parse(request.body);
          const { tenantId } = request.user as JwtPayload;
          assertCampaign(await journeys.getJourneyOrThrow(tenantId, id));
          const context = await visibleRecord(request.headers.authorization, tenantId, 'contact', entityId);
          if (context.gdprConsent !== true || context.doNotEmail !== false || !context.email) {
            throw new ValidationError('Verify contact permission and email before enrollment.');
          }
          const row = await journeys.enroll(tenantId, id, 'contact', entityId, context);
          return reply.code(row.created ? 201 : 200).send({ success: true,
            data: { id: row.id, created: row.created, status: row.status },
          });
        });

      r.post(
        '/journeys/:id/exit',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.EXECUTE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const body = request.body as { entityId?: string; reason?: string };
          if (!body.entityId) throw new ValidationError('entityId is required');
          const jwt = request.user as JwtPayload;
          await journeys.exitEnrollment(jwt.tenantId, id, body.entityId, body.reason ?? 'MANUAL_EXIT');
          return reply.send({ success: true, data: { exited: true } });
        }
      );
    },
    { prefix: '/api/v1/command-center' }
  );
}
