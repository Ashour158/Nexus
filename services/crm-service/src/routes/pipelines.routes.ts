import { canConfigurePipelines } from '../lib/pipeline-admin.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requireAnyPermission,
  checkPermission,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import {
  CreatePipelineSchema,
  CreateStageSchema,
  IdParamSchema,
  UpdatePipelineSchema,
  UpdateStageSchema,
} from '@nexus/validation';
import type { CrmPrisma } from '../prisma.js';
import { createPipelinesService } from '../services/pipelines.service.js';

async function pipelineAdmin(request: FastifyRequest, reply: FastifyReply) {
  if (!canConfigurePipelines(request.user as JwtPayload)) {
    return reply.code(403).send({ success: false, error: {
      code: 'FORBIDDEN', message: 'Only a workspace super administrator can configure pipelines and stages.',
    } });
  }
}

const PipelineStageParamsSchema = z.object({
  id: z.string().cuid(),
  stageId: z.string().cuid(),
});

export async function registerPipelinesRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma
): Promise<void> {
  const pipelines = createPipelinesService(prisma);
  // Reps need a destination picker, not settings access, unscoped deal counts
  // or administrative configuration. Keep the projected read tenant-bound.
  const picker = requireAnyPermission([PERMISSIONS.SETTINGS.READ, PERMISSIONS.DEALS.READ]);
  const stageFields = {
    id: true, pipelineId: true, name: true, order: true, probability: true, color: true,
    isWon: true, isLost: true, rottenDays: true, requiredFields: true,
  } as const;

  await app.register(
    async (r) => {
      r.get(
        '/pipelines',
        { preHandler: picker },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          if ((request.query as { setup?: string }).setup === 'true' && !canConfigurePipelines(jwt)) {
            return pipelineAdmin(request, reply);
          }
          if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.SETTINGS.READ)) {
            const rows = await prisma.pipeline.findMany({
              where: { tenantId: jwt.tenantId, isActive: true, deletedAt: null },
              select: {
                id: true, name: true, type: true, currency: true, isDefault: true, isActive: true,
                stages: { where: { tenantId: jwt.tenantId, deletedAt: null }, select: stageFields, orderBy: { order: 'asc' } },
              },
              orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
            });
            return reply.send({ success: true, data: rows });
          }
          const result = await pipelines.listPipelines(jwt.tenantId);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/pipelines',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const parsed = CreatePipelineSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const pipeline = await pipelines.createPipeline(jwt.tenantId, parsed.data);
          return reply.code(201).send({ success: true, data: pipeline });
        }
      );

      r.get(
        '/pipelines/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const result = await pipelines.getPipelineById(jwt.tenantId, id);
          return reply.send({ success: true, data: result });
        }
      );

      r.patch(
        '/pipelines/:id',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = UpdatePipelineSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const pipeline = await pipelines.updatePipeline(jwt.tenantId, id, parsed.data);
          return reply.send({ success: true, data: pipeline });
        }
      );

      r.delete(
        '/pipelines/:id',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await pipelines.deletePipeline(jwt.tenantId, id);
          return reply.send({ success: true, data: { id, deleted: true } });
        }
      );

      r.post(
        '/pipelines/:id/restore',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const pipeline = await pipelines.restorePipeline(jwt.tenantId, id);
          return reply.send({ success: true, data: pipeline });
        }
      );

      r.get(
        '/pipelines/:id/stages',
        { preHandler: picker },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.SETTINGS.READ)) {
            const rows = await prisma.stage.findMany({
              where: { tenantId: jwt.tenantId, pipelineId: id, deletedAt: null,
                pipeline: { tenantId: jwt.tenantId, isActive: true, deletedAt: null } },
              select: stageFields,
              orderBy: { order: 'asc' },
            });
            return reply.send({ success: true, data: rows });
          }
          const result = await pipelines.listStages(jwt.tenantId, id);
          return reply.send({ success: true, data: result });
        }
      );

      r.put('/pipelines/:id/stages', { preHandler: pipelineAdmin }, async (request, reply) => {
        const { id } = IdParamSchema.parse(request.params);
        const parsed = z.array(z.object({
          id: z.string().cuid().optional(), name: z.string().trim().min(1).max(100),
          probability: z.number().int().min(0).max(100), rottenDays: z.number().int().min(0),
          isWon: z.boolean(), isLost: z.boolean(),
        }).refine(stage => stage.rottenDays > 0 || stage.isWon || stage.isLost, {
          message: 'Open stages require a stale period of at least one day',
        })).min(1).max(200).safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Check each stage name, probability and stale period', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        const rows = await pipelines.saveStages(jwt.tenantId, id, parsed.data);
        return reply.send({ success: true, data: rows });
      });

      r.post(
        '/pipelines/:id/stages',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = CreateStageSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const stage = await pipelines.createStage(jwt.tenantId, id, parsed.data);
          return reply.code(201).send({ success: true, data: stage });
        }
      );

      r.patch(
        '/pipelines/:id/stages/:stageId',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const { id, stageId } = PipelineStageParamsSchema.parse(request.params);
          const parsed = UpdateStageSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const stage = await pipelines.updateStage(jwt.tenantId, id, stageId, parsed.data);
          return reply.send({ success: true, data: stage });
        }
      );

      r.delete(
        '/pipelines/:id/stages/:stageId',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const { id, stageId } = PipelineStageParamsSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await pipelines.deleteStage(jwt.tenantId, id, stageId);
          return reply.send({ success: true, data: { id: stageId, deleted: true } });
        }
      );

      r.post(
        '/pipelines/:id/stages/:stageId/restore',
        { preHandler: pipelineAdmin },
        async (request, reply) => {
          const { id, stageId } = PipelineStageParamsSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const stage = await pipelines.restoreStage(jwt.tenantId, id, stageId);
          return reply.send({ success: true, data: stage });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
