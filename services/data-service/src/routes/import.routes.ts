import { CRM_IMPORT_MODULES } from '../lib/import-modules.js';
import { importReceipt } from '../services/import-changes.js';
import { previewCrm } from '../services/import-preview.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { DataPrisma } from '../prisma.js';
import { createImportService } from '../services/import.service.js';
import {
  createMappingTemplateService,
  resolveMappings,
} from '../services/mapping-template.service.js';

const ModuleParams = z.object({ module: z.string().min(1) });
const JobParams = z.object({ id: z.string().cuid() });
const StatusParams = z.object({ jobId: z.string().cuid() });
const QuerySchema = z.object({
  module: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
// An import supplies EITHER an explicit `fieldMap` OR a saved `templateId`
// (which drives the column→field mapping + transforms). `fieldMap` is optional
// so a template-only request is valid.
const CreateBody = z.object({
  fileName: z.string().min(1).max(255),
  csvBase64: z.string().min(1).max(6_666_668).refine(value => Buffer.byteLength(value, 'base64') <= 5_000_000),
  fieldMap: z.record(z.string(), z.string()).optional(),
  templateId: z.string().cuid().optional(),
  reviews: z.array(z.object({
    keyHash: z.string().regex(/^[a-f0-9]{64}$/), updatedAt: z.string().datetime(),
    fields: z.array(z.string().min(1).max(64)).max(20),
  })).max(5000).optional(),
});

export async function registerImportRoutes(
  app: FastifyInstance,
  prisma: DataPrisma,
  producer: NexusProducer
) {
  const service = createImportService(prisma, producer);
  const templates = createMappingTemplateService(prisma);

  async function submit(request: FastifyRequest, reply: FastifyReply, crm: boolean) {
    const { module } = ModuleParams.parse(request.params);

    // Keep CRM disabled on the legacy event-only endpoint. The explicit CRM
    // job endpoint validates each row and waits for the CRM write to succeed.
    if (crm) z.enum(CRM_IMPORT_MODULES).parse(module);
    const CRM_IMPORT_REPLACEMENTS: Record<string, string> = {
      tasks: '/api/v1/import/crm/tasks',
      activities: '/api/v1/import/crm/activities',
      contacts: '/api/v1/contacts/bulk',
      leads: '/api/v1/import/crm/leads',
      accounts: '/api/v1/accounts/bulk',
      deals: '/api/v1/deals/import',
    };
    const replacement = CRM_IMPORT_REPLACEMENTS[module];
    if (!crm && replacement) {
      return reply.code(410).send({
        success: false,
        error: {
          code: 'GONE',
          message: `Importing ${module} through data-service is retired: it reported rows it never stored. POST the rows to ${replacement} instead.`,
          requestId: request.id,
        },
      });
    }

    const body = CreateBody.parse(request.body);
    const user = (request as any).user as { tenantId: string; sub?: string; userId?: string };
    const createdBy = user.sub ?? user.userId ?? 'system';
    if (crm && (!request.headers.authorization || createdBy === 'system')) {
      return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Sign in to import CRM records.' } });
    }

    // Resolve the effective mapping: a saved template (if referenced) drives the
    // column→field map + transforms; an explicit fieldMap overrides/supplements
    // it; otherwise fall back to identity mapping.
    let fieldMap: Record<string, string> = body.fieldMap ?? {};
    let transforms: Record<string, string> | undefined;
    if (body.templateId) {
      const tpl = await templates.get(user.tenantId, body.templateId);
      if (!tpl || tpl.module !== module) {
        return reply.code(404).send({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Mapping template not found', requestId: request.id },
        });
      }
      const resolved = resolveMappings(tpl.mappings);
      fieldMap = { ...resolved.fieldMap, ...(body.fieldMap ?? {}) };
      transforms = resolved.transforms;
    }

    const job = await service.createJob(user.tenantId, module, body.fileName, createdBy, fieldMap);
    const buffer = Buffer.from(body.csvBase64, 'base64');
    if (crm && body.reviews) void service.processJob(job.id, buffer, transforms, request.headers.authorization, body.reviews);
    else void service.processJob(job.id, buffer, transforms, request.headers.authorization);
    return reply.code(202).send({ success: true, data: job });
  }

  app.post('/api/v1/import/:module', { preHandler: requirePermission(PERMISSIONS.DATA.IMPORT) },
    (request, reply) => submit(request, reply, false));
  app.post('/api/v1/import/crm/:module/preview', { bodyLimit: 8_000_000, preHandler: requirePermission(PERMISSIONS.DATA.IMPORT) },
    async (request, reply) => {
      const { module } = z.object({ module: z.enum(CRM_IMPORT_MODULES) }).parse(request.params);
      const body = CreateBody.parse(request.body);
      const { user } = request as FastifyRequest & { user: { tenantId: string; sub: string } };
      try {
        const result = await previewCrm({ module, tenantId: user.tenantId, createdBy: user.sub },
          request.headers.authorization, Buffer.from(body.csvBase64, 'base64'), body.fieldMap ?? {},
          undefined, prisma);
        return { success: true, data: result };
      } catch (err) {
        return reply.code(422).send({ success: false, error: {
          code: 'INVALID_PREVIEW', message: err instanceof Error ? err.message : 'Could not preview CSV.',
        } });
      }
    });
  app.post('/api/v1/import/crm/:module', { bodyLimit: 8_000_000, preHandler: requirePermission(PERMISSIONS.DATA.IMPORT) },
    (request, reply) => submit(request, reply, true));

  for (const method of ['GET','POST'] as const) {
    app.route({ method, url: '/api/v1/import/jobs/:id/changes', preHandler: requirePermission(PERMISSIONS.DATA.IMPORT),
      handler: async (request, reply) => {
        const { id } = JobParams.parse(request.params);
        const { user } = request as FastifyRequest & { user: { tenantId: string; sub: string } };
        const job = await service.getJob(user.tenantId, id);
        if (!job || job.createdBy !== user.sub) return reply.code(404).send({ success: false });
        if (method === 'POST' && (!request.headers.authorization || job.status !== 'COMPLETED' ||
            !z.object({ reverseUpdates: z.literal(true) }).safeParse(request.body).success)) {
          return reply.code(409).send({ success: false });
        }
        return { success: true, data: await importReceipt(prisma, user.tenantId, user.sub, id,
          method === 'POST' ? request.headers.authorization : undefined) };
      },
    });
  }
  app.get('/api/v1/import/jobs/:id', { preHandler: requirePermission(PERMISSIONS.DATA.IMPORT) }, async (request, reply) => {
    const { id } = JobParams.parse(request.params);
    const user = (request as any).user as { tenantId: string };
    const data = await service.getJob(user.tenantId, id);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });

  app.get('/api/v1/import/jobs', { preHandler: requirePermission(PERMISSIONS.DATA.IMPORT) }, async (request, reply) => {
    const q = QuerySchema.parse(request.query);
    const user = (request as any).user as { tenantId: string };
    const data = await service.listJobs(user.tenantId, q.module, q.page, q.limit);
    return reply.send({ success: true, data });
  });

  app.get('/api/v1/imports/:jobId/status', { preHandler: requirePermission(PERMISSIONS.DATA.IMPORT) }, async (request, reply) => {
    const { jobId } = StatusParams.parse(request.params);
    const user = (request as any).user as { tenantId: string };

    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.flushHeaders();

    const sendEvent = (data: Record<string, unknown>) => {
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const poll = async (): Promise<void> => {
      try {
        const job = await prisma.importJob.findFirst({
          where: { id: jobId, tenantId: user.tenantId },
        });
        if (!job) {
          sendEvent({ status: 'NOT_FOUND', jobId });
          reply.raw.end();
          return;
        }
        sendEvent({
          status: job.status,
          jobId: job.id,
          totalRows: job.totalRows,
          processedRows: job.imported + job.failed,
          successRows: job.imported,
          errorRows: job.failed,
          errors: job.errors,
          progressPct:
            job.totalRows > 0
              ? Math.round(((job.imported + job.failed) / job.totalRows) * 100)
              : 0,
        });
        if (job.status === 'COMPLETED' || job.status === 'FAILED') {
          reply.raw.end();
          return;
        }
        setTimeout(() => {
          void poll();
        }, 1000);
      } catch {
        sendEvent({ status: 'ERROR' });
        reply.raw.end();
      }
    };

    request.socket.on('close', () => {
      reply.raw.end();
    });

    await poll();
  });
}
