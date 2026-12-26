import { visibleModules, searchCustomRecords, customOwner } from '../services/custom-visibility.js';
import { patchSchema } from '@nexus/validation';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { callInternalService, PERMISSIONS, checkPermission, requireAnyPermission, requirePermission, ValidationError } from '@nexus/service-utils';
import { z } from 'zod';
import { IdParamSchema } from '@nexus/validation';
import type { MetadataPrisma } from '../prisma.js';
import { createCustomModulesService } from '../services/custom-modules.service.js';
import { createCustomRecordsService } from '../services/custom-records.service.js';
import { evaluateFormula } from '../services/formula-engine.js';
import { registerColumnViews } from './column-views.js';

// ── Body schemas ──────────────────────────────────────────────────────────────
const CreateModuleBody = z.object({
  apiName: z.string().min(1).max(60),
  label: z.string().min(1).max(120),
  pluralLabel: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  icon: z.string().max(120).optional(),
  isActive: z.boolean().optional(),
});
const UpdateModuleBody = z.object({
  label: z.string().min(1).max(120).optional(),
  pluralLabel: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  icon: z.string().max(120).optional(),
  isActive: z.boolean().optional(),
});
const CreateFieldBody = z.object({
  apiName: z.string().min(1).max(60),
  label: z.string().min(1).max(120),
  type: z.string().min(1).max(20),
  required: z.boolean().optional(),
  unique: z.boolean().optional(),
  options: z.unknown().optional(),
  formula: z.string().max(4000).optional(),
  lookupModule: z.string().max(60).optional(),
  defaultValue: z.unknown().optional(),
  sortOrder: z.number().int().optional(),
});
const UpdateFieldBody = CreateFieldBody.partial();
const ReorderBody = z.object({
  order: z.array(z.object({ id: z.string().min(1), sortOrder: z.number().int() })).max(500),
});
const CreateLayoutBody = z.object({
  name: z.string().min(1).max(120),
  sections: z.array(z.object({ title: z.string().optional(), columns: z.number().int().optional(), fields: z.array(z.string()).optional() })).default([]),
  isDefault: z.boolean().optional(),
});
const UpdateLayoutBody = patchSchema(CreateLayoutBody);
const RecordBody = z.union([
  z.object({ data: z.record(z.string(), z.unknown()) }),
  z.object({ values: z.record(z.string(), z.unknown()) }).transform(({ values }) => ({ data: values })),
]);
const FormulaEvalBody = z.object({
  formula: z.string().min(1).max(4000),
  record: z.record(z.string(), z.unknown()).default({}),
});

const ModuleParam = z.object({ moduleId: z.string().min(1) });
const ModuleChildParam = z.object({ moduleId: z.string().min(1), id: z.string().min(1) });

export async function registerCustomModulesRoutes(app: FastifyInstance, prisma: MetadataPrisma): Promise<void> {
  const modules = createCustomModulesService(prisma);
  const records = createCustomRecordsService(prisma);

  await app.register(
    async (r) => {
      registerColumnViews(r, prisma);
      const READ = { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) };
      const WRITE = { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) };
      const visible = async (request: FastifyRequest, reply: FastifyReply) => {
        const jwt = request.user as JwtPayload;
        const { moduleId, id } = request.params as { moduleId: string; id?: string };
        const [module] = await visibleModules(prisma, jwt, moduleId);
        const ownerId = customOwner(jwt, request.method !== 'GET');
        if (!module || (id && ownerId && !(await prisma.customRecord.findFirst({
          where: { tenantId: jwt.tenantId, id, moduleId, ownerId }, select: { id: true },
        })))) return reply.code(404).send({ success: false, error: 'Record unavailable' });
      };
      const DATA_READ = { preHandler: [requirePermission(PERMISSIONS.DATA.READ), visible] };
      const DATA_WRITE = { preHandler: [requirePermission(PERMISSIONS.DATA.READ), requirePermission(PERMISSIONS.DATA.UPDATE), visible] };

      r.get('/custom-modules/search', { preHandler: requirePermission(PERMISSIONS.DATA.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { q, limit, offset } = z.object({
          q: z.string().trim().min(1).max(300), limit: z.coerce.number().int().min(1).max(100).default(20),
          offset: z.coerce.number().int().nonnegative().default(0),
        }).parse(request.query);
        const data = await searchCustomRecords(prisma, jwt, q, offset, limit);
        return reply.send({ success: true, data });
      });

      // ── Modules ─────────────────────────────────────────────────────────────
      const catalog = requireAnyPermission([PERMISSIONS.SETTINGS.READ, PERMISSIONS.DATA.READ]);
      r.get('/custom-modules', { preHandler: catalog }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: checkPermission(jwt.permissions ?? [], PERMISSIONS.SETTINGS.READ) ? await modules.listModules(jwt.tenantId) : await visibleModules(prisma, jwt) });
      });
      r.get('/custom-modules/capacity', WRITE, async request => {
        const { tenantId } = request.user as JwtPayload;
        const { data } = await callInternalService<{ data: {
          plan: { enabled: boolean; limits: { custom_modules?: { limit: number; mode: 'hard' | 'soft' } } } | null;
          counters: { metric: string; period: string; used: number }[];
        } }>({
          service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000',
          tenantId, method: 'GET', path: '/api/v1/internal/usage',
        });
        const policy = data.plan?.enabled ? data.plan.limits.custom_modules : undefined;
        const used = data.counters.find(c => c.metric === 'custom_modules' && c.period === 'active')?.used ?? 0;
        const { limit, mode } = policy ?? { limit: 0, mode: 'hard' };
        return { success: true, data: { allowed: mode === 'soft' || used < limit, used, limit, mode } };
      });
      r.post('/custom-modules', WRITE, async (request, reply) => {
        const parsed = CreateModuleBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.code(201).send({ success: true, data: await modules.createModule(jwt.tenantId, parsed.data) });
      });
      r.get('/custom-modules/:id', { preHandler: catalog }, async (request, reply) => {
        const { id } = IdParamSchema.parse(request.params);
        const jwt = request.user as JwtPayload;
        if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.SETTINGS.READ)) {
          const [module] = await visibleModules(prisma, jwt, id);
          if (!module) return reply.code(404).send({ success: false, error: 'Module unavailable' });
          return reply.send({ success: true, data: module });
        }
        return reply.send({ success: true, data: await modules.getModule(jwt.tenantId, id) });
      });
      r.patch('/custom-modules/:id', WRITE, async (request, reply) => {
        const { id } = IdParamSchema.parse(request.params);
        const parsed = UpdateModuleBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await modules.updateModule(jwt.tenantId, id, parsed.data) });
      });
      r.delete('/custom-modules/:id', WRITE, async (request, reply) => {
        const { id } = IdParamSchema.parse(request.params);
        const jwt = request.user as JwtPayload;
        await modules.deleteModule(jwt.tenantId, id);
        return reply.send({ success: true, data: { id, deleted: true } });
      });

      // ── Fields ──────────────────────────────────────────────────────────────
      const readableModule = { preHandler: [catalog, async (req: FastifyRequest, reply: FastifyReply) => {
        if (!checkPermission((req.user as JwtPayload).permissions ?? [], PERMISSIONS.SETTINGS.READ)) return visible(req, reply);
      }] };
      r.get('/custom-modules/:moduleId/fields', readableModule, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await modules.listFields(jwt.tenantId, moduleId) });
      });
      r.post('/custom-modules/:moduleId/fields', WRITE, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const parsed = CreateFieldBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.code(201).send({ success: true, data: await modules.addField(jwt.tenantId, moduleId, parsed.data) });
      });
      // Reorder must precede the :id route so "reorder" isn't captured as an id.
      r.patch('/custom-modules/:moduleId/fields/reorder', WRITE, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const parsed = ReorderBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await modules.reorderFields(jwt.tenantId, moduleId, parsed.data.order) });
      });
      r.patch('/custom-modules/:moduleId/fields/:id', WRITE, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const parsed = UpdateFieldBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await modules.updateField(jwt.tenantId, moduleId, id, parsed.data) });
      });
      r.delete('/custom-modules/:moduleId/fields/:id', WRITE, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        await modules.removeField(jwt.tenantId, moduleId, id);
        return reply.send({ success: true, data: { id, deleted: true } });
      });

      // ── Layouts ─────────────────────────────────────────────────────────────
      r.get('/custom-modules/:moduleId/layouts', readableModule, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await modules.listLayouts(jwt.tenantId, moduleId) });
      });
      r.post('/custom-modules/:moduleId/layouts', WRITE, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const parsed = CreateLayoutBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.code(201).send({ success: true, data: await modules.createLayout(jwt.tenantId, moduleId, parsed.data) });
      });
      r.get('/custom-modules/:moduleId/layouts/:id', READ, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await modules.getLayout(jwt.tenantId, moduleId, id) });
      });
      r.patch('/custom-modules/:moduleId/layouts/:id', WRITE, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const parsed = UpdateLayoutBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await modules.updateLayout(jwt.tenantId, moduleId, id, parsed.data) });
      });
      r.delete('/custom-modules/:moduleId/layouts/:id', WRITE, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        await modules.deleteLayout(jwt.tenantId, moduleId, id);
        return reply.send({ success: true, data: { id, deleted: true } });
      });

      // ── Records ─────────────────────────────────────────────────────────────
      r.get('/custom-modules/:moduleId/records', DATA_READ, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        const q = request.query as Record<string, string | undefined>;
        const page = q.page ? Number(q.page) : undefined;
        const pageSize = q.pageSize ? Number(q.pageSize) : undefined;
        let filter: Record<string, unknown> | undefined;
        const search = q.view === 'register' ? q.filter?.trim() : undefined;
        if (q.filter && !search) {
          try { filter = JSON.parse(q.filter); } catch { filter = undefined; }
        }
        const recordId = z.string().trim().min(1).max(128).optional().parse(q.recordId);
        const result = await records.listRecords(jwt.tenantId, moduleId, { page, pageSize, filter, recordId, search, archived: q.archived === 'true', viewer: jwt, ownerId: customOwner(jwt) });
        if (q.view === 'register') return reply.send({ success: true, data: {
          ...result.pagination, data: result.data.map(row => ({ ...row, values: row.data })),
        } });
        return reply.send({ success: true, ...result });
      });
      r.post('/custom-modules/:moduleId/records/correct', DATA_WRITE, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        const input = z.object({
          field:z.string().min(1).max(60), value:z.union([z.string().trim().min(1).max(2000), z.number().finite(), z.boolean()]),
          preview:z.boolean().default(true),
          rows:z.array(z.object({ id:z.string().min(1).max(100), updatedAt:z.string().datetime() })).min(1).max(100)
            .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
        }).strict().safeParse(request.body);
        if (!input.success) throw new ValidationError('Invalid correction', input.error.flatten());
        const data = await records.correctRecords(jwt.tenantId,moduleId,customOwner(jwt,true),input.data);
        return reply.send({ success:true, data });
      });
      r.post('/custom-modules/:moduleId/records', DATA_WRITE, async (request, reply) => {
        const { moduleId } = ModuleParam.parse(request.params);
        const parsed = RecordBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        const rec = await records.createRecord(jwt.tenantId, moduleId, parsed.data.data, jwt.sub);
        return reply.code(201).send({ success: true, data: rec });
      });
      r.get('/custom-modules/:moduleId/records/:id', DATA_READ, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        const row = await records.getRecord(jwt.tenantId, moduleId, id, jwt);
        return reply.send({ success: true, data: { ...row, values: row.data } });
      });
      r.patch('/custom-modules/:moduleId/records/:id', DATA_WRITE, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const parsed = RecordBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        return reply.send({ success: true, data: await records.updateRecord(jwt.tenantId, moduleId, id, parsed.data.data, customOwner(jwt, true)) });
      });
      r.post('/custom-modules/:moduleId/records/:id/archive', DATA_WRITE, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        const { archived } = z.object({ archived: z.boolean() }).parse(request.body);
        const where = { id, moduleId, tenantId: jwt.tenantId, ownerId: customOwner(jwt, true) };
        const changed = await prisma.customRecord.updateMany({
          where: { ...where, tenantId: jwt.tenantId, archivedAt: archived ? null : { not: null } },
          data: { archivedAt: archived ? new Date() : null },
        });
        if (!changed.count && !(await prisma.customRecord.findFirst({ where, select: { id: true } }))) {
          return reply.code(404).send({ success: false, error: 'Record unavailable' });
        }
        return reply.send({ success: true, data: { id, archived } });
      });
      r.delete('/custom-modules/:moduleId/records/:id', DATA_WRITE, async (request, reply) => {
        const { moduleId, id } = ModuleChildParam.parse(request.params);
        const jwt = request.user as JwtPayload;
        await records.deleteRecord(jwt.tenantId, moduleId, id, customOwner(jwt, true));
        return reply.send({ success: true, data: { id, deleted: true } });
      });

      // ── Formula preview (test a formula against sample data) ─────────────────
      // FAIL-OPEN: the engine is total, so this always returns 200 with an
      // { ok, value, error? } payload rather than throwing.
      r.post('/formula/evaluate', READ, async (request, reply) => {
        const parsed = FormulaEvalBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const result = evaluateFormula(parsed.data.formula, parsed.data.record);
        const value = result.value instanceof Date ? result.value.toISOString() : result.value;
        return reply.send({ success: true, data: { ok: result.ok, value, error: result.error } });
      });
    },
    { prefix: '/api/v1' }
  );
}
