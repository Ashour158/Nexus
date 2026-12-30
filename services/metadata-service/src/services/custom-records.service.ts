import type { JwtPayload } from '@nexus/shared-types';
import { customOwner, searchCustomRecords } from './custom-visibility.js';
import { hydrateRollups } from './live-rollups.js';
import { NexusError, NotFoundError, ValidationError } from '@nexus/service-utils';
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
  // Pair with the serializable dependency scan on schema changes. The catalog
  // read and JSON write must belong to the same transaction for PostgreSQL
  // to reject a concurrent schema deletion or a conflicting unique value.
  async function writeRecords<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    try {
      return await prisma.$transaction(work, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
        throw new NexusError('CONFLICT', 'The record or schema changed. Reload and retry.', 409);
      }
      throw error;
    }
  }

  async function loadModuleOrThrow(tenantId: string, moduleId: string, db: Prisma.TransactionClient = prisma) {
    const mod = await db.customModule.findFirst({ where: { id: moduleId, tenantId } });
    if (!mod) throw new NotFoundError('CustomModule', moduleId);
    return mod;
  }
  async function loadRecordOrThrow(tenantId: string, moduleId: string, id: string, ownerId?: string, db: Prisma.TransactionClient = prisma): Promise<CustomRecord> {
    const rec = await db.customRecord.findFirst({ where: { id, tenantId, moduleId, ownerId, archivedAt: null } });
    if (!rec) throw new NotFoundError('CustomRecord', id);
    return rec;
  }
  function getFields(tenantId: string, moduleId: string, db: Prisma.TransactionClient = prisma): Promise<CustomModuleField[]> {
    return db.customModuleField.findMany({ where: { tenantId, moduleId }, orderBy: { sortOrder: 'asc' } });
  }

  /**
   * DB-level uniqueness probe for `unique` fields. Uses a JSON path equality
   * filter and excludes the record being updated.
   */
  async function assertUnique(
    tx: Prisma.TransactionClient,
    tenantId: string,
    moduleId: string,
    checks: { apiName: string; value: unknown }[],
    excludeId?: string
  ): Promise<void> {
    for (const { apiName, value } of checks) {
      const clash = await tx.customRecord.findFirst({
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
      return writeRecords(async tx => {
        const mod = await loadModuleOrThrow(tenantId, moduleId, tx);
        const fields = await getFields(tenantId, moduleId, tx);
        const fieldDefs = fields.map(toFieldDef);
        if (Object.keys(data ?? {}).some(key => !fields.some(field => field.apiName === key))) {
          throw new ValidationError('Unknown field. Reload the module before saving.');
        }

        const result = validateCustomRecord(fieldDefs, data ?? {}, { partial: false });
        if (!result.valid) throw new ValidationError('Record failed validation', { issues: result.issues });
        await assertUnique(tx, tenantId, moduleId, result.uniqueChecks);

        const stored = withFormulas(result.coerced, fields);
        validateComplianceReview(mod.apiName, stored);
        const rec = await tx.customRecord.create({
          data: { tenantId, moduleId, data: stored as Prisma.InputJsonValue, ownerId: ownerId ?? null },
        });
        return { ...rec, data: stored };
      });
    },

    async updateRecord(tenantId: string, moduleId: string, id: string, data: Record<string, unknown>, ownerId?: string) {
      return writeRecords(async tx => {
        const mod = await loadModuleOrThrow(tenantId, moduleId, tx);
        const fields = await getFields(tenantId, moduleId, tx);
        const fieldDefs = fields.map(toFieldDef);
        if (Object.keys(data ?? {}).some(key => !fields.some(field => field.apiName === key))) {
          throw new ValidationError('Unknown field. Reload the module before saving.');
        }
        const existing = await loadRecordOrThrow(tenantId, moduleId, id, ownerId, tx);

        const result = validateCustomRecord(fieldDefs, data ?? {}, { partial: true });
        if (!result.valid) throw new ValidationError('Record failed validation', { issues: result.issues });
        await assertUnique(tx, tenantId, moduleId, result.uniqueChecks, id);

        const merged = { ...((existing.data as Record<string, unknown>) ?? {}), ...result.coerced };
        const stored = withFormulas(merged, fields);
        validateComplianceReview(mod.apiName, stored);
        const rec = await tx.customRecord.update({ where: { id, tenantId, moduleId, ownerId, archivedAt: null, updatedAt: existing.updatedAt }, data: { data: stored as Prisma.InputJsonValue } });
        return { ...rec, data: stored };
      });
    },

    // Validate one uniform scalar edit. Preview and apply share the same
    // field policy, viewer scope and revision check. No arbitrary JSON writes.
    async correctRecords(tenantId: string, moduleId: string, ownerId: string | undefined,
        change: { field: string; value: string | number | boolean; preview: boolean; rows: {id:string; updatedAt:string}[] }) {
      return writeRecords(async tx => {
        const mod = await loadModuleOrThrow(tenantId, moduleId, tx);
        const fields = await getFields(tenantId, moduleId, tx);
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
          const existing = await tx.customRecord.findFirst({ where });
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
          const write = await tx.customRecord.updateMany({
            where: { tenantId, moduleId, ownerId, id: item.id, archivedAt: null, updatedAt: existing.updatedAt },
            data:{ data:stored as Prisma.InputJsonValue },
          });
          outcomes.push({ ...detail, status:write.count === 1 ? 'saved' : 'conflict' });
        }
        return outcomes;
      });
    },

    async deleteRecord(tenantId: string, moduleId: string, id: string, ownerId?: string): Promise<void> {
      await loadModuleOrThrow(tenantId, moduleId);
      await loadRecordOrThrow(tenantId, moduleId, id, ownerId);
      await prisma.customRecord.delete({ where: { id, tenantId, moduleId, ownerId, archivedAt: null } });
    },
  };
}

export type CustomRecordsService = ReturnType<typeof createCustomRecordsService>;
