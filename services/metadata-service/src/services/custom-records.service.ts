import type { JwtPayload } from '@nexus/shared-types';
import { customOwner, searchCustomRecords } from './custom-visibility.js';
import { hydrateRollups } from './live-rollups.js';
import { NotFoundError, ValidationError } from '@nexus/service-utils';
import { Prisma } from '../../../../node_modules/.prisma/metadata-client/index.js';
import type { CustomModuleField, CustomRecord } from '../../../../node_modules/.prisma/metadata-client/index.js';
import type { MetadataPrisma } from '../prisma.js';
import { validateCustomRecord, type FieldDef } from './custom-record-validator.js';
import { computeFormula } from './formula-engine.js';

export interface ListRecordsQuery {
  recordId?: string;
  ownerId?: string;
  archived?: boolean;
  search?: string;
  viewer?: JwtPayload;
  page?: number;
  pageSize?: number;
  /** Simple equality filter over data fields: { fieldApiName: value }. */
  filter?: Record<string, unknown>;
}

const MAX_PAGE_SIZE = 200;

function toFieldDef(f: CustomModuleField): FieldDef {
  return { apiName: f.apiName, label: f.label, type: f.type, required: f.required, unique: f.unique, options: f.options };
}

/**
 * Compute every FORMULA field for a record's data map and return a shallow copy
 * with those keys populated. Non-throwing (computeFormula is total).
 */
function withFormulas(data: Record<string, unknown>, fields: CustomModuleField[]): Record<string, unknown> {
  const out = { ...data };
  for (const f of fields) {
    if (String(f.type).toUpperCase() === 'FORMULA') {
      const val = computeFormula(f.formula, out);
      out[f.apiName] = val instanceof Date ? val.toISOString() : val;
    }
  }
  return out;
}

export function validateComplianceReview(moduleName:string, data:Record<string,unknown>) {
  if (moduleName !== 'compliance_review' || data.outcome !== 'Cleared') return;
  if (typeof data.reviewer !== 'string' || !data.reviewer.trim() ||
      typeof data.evidence_link !== 'string' || !URL.canParse(data.evidence_link) ||
      new URL(data.evidence_link).protocol !== 'https:') {
    throw new ValidationError('A cleared review requires the reviewer and a secure HTTPS evidence link.');
  }
}

export function createCustomRecordsService(prisma: MetadataPrisma) {
  async function loadModuleOrThrow(tenantId: string, moduleId: string) {
    const mod = await prisma.customModule.findFirst({ where: { id: moduleId, tenantId } });
    if (!mod) throw new NotFoundError('CustomModule', moduleId);
    return mod;
  }
  async function loadRecordOrThrow(tenantId: string, moduleId: string, id: string, ownerId?: string): Promise<CustomRecord> {
    const rec = await prisma.customRecord.findFirst({ where: { id, tenantId, moduleId, ownerId, archivedAt: null } });
    if (!rec) throw new NotFoundError('CustomRecord', id);
    return rec;
  }
  function getFields(tenantId: string, moduleId: string): Promise<CustomModuleField[]> {
    return prisma.customModuleField.findMany({ where: { tenantId, moduleId }, orderBy: { sortOrder: 'asc' } });
  }

  /**
   * DB-level uniqueness probe for `unique` fields. Uses a JSON path equality
   * filter; excludes the record being updated. Fail-open on query error.
   */
  async function assertUnique(
    tenantId: string,
    moduleId: string,
    checks: { apiName: string; value: unknown }[],
    excludeId?: string
  ): Promise<void> {
    for (const { apiName, value } of checks) {
      try {
        const clash = await prisma.customRecord.findFirst({
          where: {
            tenantId,
            moduleId,
            ...(excludeId ? { NOT: { id: excludeId } } : {}),
            data: { path: [apiName], equals: value as Prisma.InputJsonValue },
          },
          select: { id: true },
        });
        if (clash) {
          throw new ValidationError('Record failed validation', {
            issues: [{ field: apiName, message: `${apiName} must be unique; value already exists.` }],
          });
        }
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        // Query problem (e.g. JSON path unsupported) => skip this uniqueness check (fail-open).
      }
    }
  }

  return {
    async listRecords(tenantId: string, moduleId: string, query: ListRecordsQuery = {}) {
      await loadModuleOrThrow(tenantId, moduleId);
      const fields = await getFields(tenantId, moduleId);

      const page = Math.max(1, Math.trunc(query.page ?? 1) || 1);
      const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(query.pageSize ?? 25) || 25));

      const where: Prisma.CustomRecordWhereInput = { tenantId, moduleId, archivedAt: query.archived ? { not: null } : null, ...(query.ownerId && { ownerId: query.ownerId }) };
      const filter = query.filter && typeof query.filter === 'object' ? query.filter : {};
      const andFilters: Prisma.CustomRecordWhereInput[] = [];
      for (const [key, value] of Object.entries(filter)) {
        if (value === undefined) continue;
        andFilters.push({ data: { path: [key], equals: value as Prisma.InputJsonValue } });
      }
      if (andFilters.length) where.AND = andFilters;

      const matches = query.search && query.viewer
        ? await searchCustomRecords(prisma, query.viewer, query.search, (page - 1) * pageSize, pageSize,
          { moduleId, archived: Boolean(query.archived) })
        : null;
      if (matches) where.id = { in: matches.hits.map(hit => hit.id) };
      if (query.recordId) where.AND = [...andFilters, { id: query.recordId }];
      const [total, rows] = await Promise.all([
        matches && !query.recordId ? matches.total : prisma.customRecord.count({ where }),
        prisma.customRecord.findMany({
          where,
          orderBy: matches ? [{ id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: matches ? 0 : (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);

      const data = rows.map((r) => ({
        ...r,
        data: withFormulas((r.data as Record<string, unknown>) ?? {}, fields),
      }));

      if (query.viewer) await hydrateRollups(prisma, query.viewer, fields, data);
      return { data, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
    },

    async getRecord(tenantId: string, moduleId: string, id: string, viewer?: JwtPayload) {
      await loadModuleOrThrow(tenantId, moduleId);
      const fields = await getFields(tenantId, moduleId);
      const rec = await loadRecordOrThrow(tenantId, moduleId, id, viewer && customOwner(viewer));
      const row = { ...rec, data: withFormulas((rec.data as Record<string, unknown>) ?? {}, fields) };
      if (viewer) await hydrateRollups(prisma, viewer, fields, [row]);
      return row;
    },

    async createRecord(tenantId: string, moduleId: string, data: Record<string, unknown>, ownerId?: string) {
      const mod = await loadModuleOrThrow(tenantId, moduleId);
      const fields = await getFields(tenantId, moduleId);
      const fieldDefs = fields.map(toFieldDef);

      const result = validateCustomRecord(fieldDefs, data ?? {}, { partial: false });
      if (!result.valid) throw new ValidationError('Record failed validation', { issues: result.issues });
      await assertUnique(tenantId, moduleId, result.uniqueChecks);

      const stored = withFormulas(result.coerced, fields);
      validateComplianceReview(mod.apiName, stored);
      const rec = await prisma.customRecord.create({
        data: { tenantId, moduleId, data: stored as Prisma.InputJsonValue, ownerId: ownerId ?? null },
      });
      return { ...rec, data: stored };
    },

    async updateRecord(tenantId: string, moduleId: string, id: string, data: Record<string, unknown>, ownerId?: string) {
      const mod = await loadModuleOrThrow(tenantId, moduleId);
      const fields = await getFields(tenantId, moduleId);
      const fieldDefs = fields.map(toFieldDef);
      const existing = await loadRecordOrThrow(tenantId, moduleId, id, ownerId);

      const result = validateCustomRecord(fieldDefs, data ?? {}, { partial: true });
      if (!result.valid) throw new ValidationError('Record failed validation', { issues: result.issues });
      await assertUnique(tenantId, moduleId, result.uniqueChecks, id);

      const merged = { ...((existing.data as Record<string, unknown>) ?? {}), ...result.coerced };
      const stored = withFormulas(merged, fields);
      validateComplianceReview(mod.apiName, stored);
      const rec = await prisma.customRecord.update({ where: { id, tenantId, moduleId, ownerId, archivedAt: null, updatedAt: existing.updatedAt }, data: { data: stored as Prisma.InputJsonValue } });
      return { ...rec, data: stored };
    },

    // Validate one uniform scalar edit. Preview and apply share the same
    // field policy, viewer scope and revision check. No arbitrary JSON writes.
    async correctRecords(tenantId: string, moduleId: string, ownerId: string | undefined,
        change: { field: string; value: string | number | boolean; preview: boolean; rows: {id:string; updatedAt:string}[] }) {
      const mod = await loadModuleOrThrow(tenantId, moduleId);
      const fields = await getFields(tenantId, moduleId);
      const field = fields.find(f => f.apiName === change.field);
      if (!field || field.unique || !['TEXT','NUMBER','BOOLEAN','DATE','DATETIME','PICKLIST'].includes(field.type) ||
          /^(?:currency|currencyCode|ownerId|status|consent|emailOptOut|doNotContact)$/i.test(field.apiName)) {
        throw new ValidationError('Choose an editable non-unique field.');
      }
      const result = validateCustomRecord(fields.map(toFieldDef), { [field.apiName]: change.value }, {partial:true});
      if (!result.valid || !Object.hasOwn(result.coerced, field.apiName)) {
        throw new ValidationError('Invalid correction', { issues:result.issues });
      }
      const outcomes = [];
      for (const item of change.rows) {
        const where = { tenantId, moduleId, ownerId, id:item.id, archivedAt:null };
        try {
          const existing = await prisma.customRecord.findFirst({ where });
          if (!existing) { outcomes.push({ id:item.id, status:'unavailable' }); continue; }
          const updatedAt = existing.updatedAt.toISOString();
          const current = existing.data as Record<string,unknown>;
          const before = current[field.apiName] ?? null;
          const after = result.coerced[field.apiName];
          const detail = { id:item.id, updatedAt, before, after };
          if (updatedAt !== item.updatedAt) { outcomes.push({ ...detail, status:'conflict' }); continue; }
          if (before === after) { outcomes.push({ ...detail, status:'unchanged' }); continue; }
          const candidate = withFormulas({ ...current, ...result.coerced }, fields);
          try { validateComplianceReview(mod.apiName, candidate); }
          catch { outcomes.push({ ...detail, status:'invalid' }); continue; }
          if (change.preview) { outcomes.push({ ...detail, status:'ready' }); continue; }
          const stored = candidate;
          const write = await prisma.customRecord.updateMany({
            where: { tenantId, moduleId, ownerId, id: item.id, archivedAt: null, updatedAt: existing.updatedAt },
            data:{ data:stored as Prisma.InputJsonValue },
          });
          outcomes.push({ ...detail, status:write.count === 1 ? 'saved' : 'conflict' });
        } catch {
          outcomes.push({ id:item.id, status:'unconfirmed' });
        }
      }
      return outcomes;
    },

    async deleteRecord(tenantId: string, moduleId: string, id: string, ownerId?: string): Promise<void> {
      await loadModuleOrThrow(tenantId, moduleId);
      await loadRecordOrThrow(tenantId, moduleId, id, ownerId);
      await prisma.customRecord.delete({ where: { id, tenantId, moduleId, ownerId, archivedAt: null } });
    },
  };
}

export type CustomRecordsService = ReturnType<typeof createCustomRecordsService>;
