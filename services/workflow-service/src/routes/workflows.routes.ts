import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, ValidationError, requirePermission } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import { createWorkflowsService } from '../services/workflows.service.js';
import { simulateWorkflow } from '../engine/simulate.js';
import type { NexusProducer } from '@nexus/kafka';

const IdParamSchema = z.object({ id: z.string().cuid() });
const ListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const CreateWorkflowSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  trigger: z.string().min(1).max(100),
  triggerConditions: z.record(z.unknown()).default({}),
  nodes: z.array(z.unknown()).min(1),
  edges: z.array(z.unknown()).default([]),
});
const UpdateWorkflowSchema = CreateWorkflowSchema.partial();
const TestRunSchema = z.object({ payload: z.record(z.unknown()).default({}) });

export async function registerWorkflowsRoutes(
  app: FastifyInstance,
  prisma: WorkflowPrisma,
  _producer: NexusProducer
): Promise<void> {
  const workflows = createWorkflowsService(prisma);

  await app.register(
    async (r) => {
      r.get('/workflows', { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) }, async (request, reply) => {
        const parsed = ListQuerySchema.safeParse(request.query);
        if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        const result = await workflows.listWorkflows(jwt.tenantId, parsed.data.page, parsed.data.limit);
        return reply.send({ success: true, data: result });
      });

      r.post('/workflows', { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.CREATE) }, async (request, reply) => {
        const parsed = CreateWorkflowSchema.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        const row = await workflows.createWorkflow(jwt.tenantId, parsed.data);
        return reply.code(201).send({ success: true, data: row });
      });

      r.patch('/workflows/:id', { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) }, async (request, reply) => {
        const id = IdParamSchema.parse(request.params).id;
        const parsed = UpdateWorkflowSchema.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        const row = await workflows.updateWorkflow(jwt.tenantId, id, parsed.data, jwt.sub);
        return reply.send({ success: true, data: row });
      });

      r.post('/workflows/:id/activate', { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) }, async (request, reply) => {
        const id = IdParamSchema.parse(request.params).id;
        const jwt = request.user as JwtPayload;
        const row = await workflows.activateWorkflow(jwt.tenantId, id);
        return reply.send({ success: true, data: row });
      });

      r.post('/workflows/:id/deactivate', { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) }, async (request, reply) => {
        const id = IdParamSchema.parse(request.params).id;
        const jwt = request.user as JwtPayload;
        const row = await workflows.deactivateWorkflow(jwt.tenantId, id);
        return reply.send({ success: true, data: row });
      });

      // Older clients use /test-run. New clients only call /simulate, which fails
      // closed if a deployment still serves the legacy live test action.
      for (const path of ['/workflows/:id/simulate', '/workflows/:id/test-run']) {
        r.post(path, { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.EXECUTE) }, async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const parsed = TestRunSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const preview = await simulateWorkflow(prisma, jwt.tenantId, id, parsed.data.payload);
          return reply.send({ success: true, data: preview });
        });
      }

      r.get('/workflows/:id/versions', { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) }, async (request, reply) => {
        const id = IdParamSchema.parse(request.params).id;
        const jwt = request.user as JwtPayload;
        const rows = await workflows.listVersions(jwt.tenantId, id);
        return reply.send({ success: true, data: rows });
      });

      r.post('/workflows/:id/rollback/:versionId', { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) }, async (request, reply) => {
        const params = z.object({ id: z.string().cuid(), versionId: z.string().cuid() }).parse(request.params);
        const jwt = request.user as JwtPayload;
        const row = await workflows.rollback(jwt.tenantId, params.id, params.versionId);
        return reply.send({ success: true, data: row });
      });
    },
    { prefix: '/api/v1' }
  );
}
