import { ValidationDomainError, type EngineContext } from '@nexus/domain-core';
import { NexusError } from '@nexus/service-utils';

export type SalesEntityType = 'lead' | 'deal';

type LeadServiceAdapter = {
  create: (tenantId: string, data: Record<string, unknown>, force?: boolean, creatorId?: string, creatorName?: string) => Promise<unknown>;
  get: (tenantId: string, id: string) => Promise<Record<string, unknown>>;
  update: (tenantId: string, id: string, data: Record<string, unknown>, userId?: string, userName?: string, roles?: string[], ifMatch?: string) => Promise<unknown>;
  archive: (tenantId: string, id: string, deletedBy?: string, deletedByName?: string) => Promise<unknown>;
  restore: (tenantId: string, id: string) => Promise<unknown>;
  convert: (tenantId: string, id: string, data: Record<string, unknown>) => Promise<unknown>;
  findDuplicates: (
    tenantId: string,
    data: { excludeId?: string; phone?: string | null; country?: string | null; email?: string | null; firstName?: string; lastName?: string; company?: string | null }
  ) => Promise<Array<Record<string, unknown> & { id: string }>>;
};

type DealServiceAdapter = {
  create: (tenantId: string, data: Record<string, unknown>, actor?: { userId: string; userEmail?: string }) => Promise<unknown>;
  get: (tenantId: string, id: string) => Promise<Record<string, unknown>>;
  update: (tenantId: string, id: string, data: Record<string, unknown>, actor?: { userId: string; userEmail?: string }, roles?: string[], ifMatch?: string) => Promise<unknown>;
  archive: (tenantId: string, id: string, deletedBy?: string, deletedByName?: string) => Promise<unknown>;
  restore: (tenantId: string, id: string) => Promise<unknown>;
  moveStage: (tenantId: string, id: string, stageId: string, loss?: { reason: string; detail?: string }) => Promise<unknown>;
  markWon: (tenantId: string, id: string) => Promise<unknown>;
  markLost: (tenantId: string, id: string, reason: string, detail?: string) => Promise<unknown>;
};

type SalesRecordSnapshot = Record<string, unknown> & { id: string };

type SalesRepository = {
  findFirst(args: unknown): Promise<SalesRecordSnapshot | null>;
  findMany(args: unknown): Promise<SalesRecordSnapshot[]>;
};

export type SalesRecordsUseCaseDeps = {
  leads: LeadServiceAdapter;
  deals: DealServiceAdapter;
  repositories: Record<SalesEntityType, SalesRepository>;
  recycle?: (input: {
    tenantId: string;
    module: 'leads' | 'deals';
    recordId: string;
    recordSnapshot: SalesRecordSnapshot;
    deletedBy: string;
  }) => Promise<void>;
};

const ALLOWED_MASS_UPDATE_FIELDS: Record<SalesEntityType, string[]> = {
  lead: ['ownerId', 'status', 'rating', 'tags', 'customFields', 'doNotContact'],
  deal: ['ownerId', 'stageId', 'pipelineId', 'forecastCategory', 'tags', 'customFields', 'status'],
};

function actor(ctx: EngineContext) {
  return ctx.audit.actor;
}

function filterAllowedFields(entityType: SalesEntityType, data: Record<string, unknown>): Record<string, unknown> {
  const allowed = ALLOWED_MASS_UPDATE_FIELDS[entityType];
  return Object.fromEntries(Object.entries(data).filter(([key]) => allowed.includes(key)));
}

function moduleName(entityType: SalesEntityType): 'leads' | 'deals' {
  return entityType === 'lead' ? 'leads' : 'deals';
}

export function createSalesRecordsUseCase(deps: SalesRecordsUseCaseDeps) {
  function service(entityType: SalesEntityType) {
    return entityType === 'lead' ? deps.leads : deps.deals;
  }

  async function create(ctx: EngineContext, input: { entityType: 'lead'; data: Record<string, unknown>; force?: boolean } | { entityType: 'deal'; data: Record<string, unknown> }): Promise<unknown> {
    if (input.entityType === 'lead') return deps.leads.create(actor(ctx).tenantId, input.data, input.force, actor(ctx).userId, actor(ctx).displayName ?? actor(ctx).email);
    return deps.deals.create(actor(ctx).tenantId, input.data, { userId: actor(ctx).userId, userEmail: actor(ctx).email });
  }

  async function get(ctx: EngineContext, input: { entityType: SalesEntityType; id: string }): Promise<Record<string, unknown>> {
    return service(input.entityType).get(actor(ctx).tenantId, input.id);
  }

  async function update(ctx: EngineContext, input: { ifMatch?: string; entityType: SalesEntityType; id: string; data: Record<string, unknown> }): Promise<unknown> {
    const callerRoles = actor(ctx).roles ?? [];
    if (input.entityType === 'lead') {
      return deps.leads.update(actor(ctx).tenantId, input.id, input.data, actor(ctx).userId, actor(ctx).email, callerRoles, ...(input.ifMatch === undefined ? [] : [input.ifMatch] as [string]));
    }
    return deps.deals.update(actor(ctx).tenantId, input.id, input.data, { userId: actor(ctx).userId, userEmail: actor(ctx).email }, callerRoles, ...(input.ifMatch === undefined ? [] : [input.ifMatch] as [string]));
  }

  async function archive(ctx: EngineContext, input: { entityType: SalesEntityType; id: string }): Promise<{ id: string; deleted: true }> {
    const row = await deps.repositories[input.entityType].findFirst({
      where: { id: input.id, tenantId: actor(ctx).tenantId },
    });
    // File the bin row first, then archive: a filing failure must stop the
    // archive, not leave a record removed with no way back. See
    // customer-records.use-case for why this is the safe order.
    if (row) await fileInBin(ctx, input.entityType, row);
    await service(input.entityType).archive(actor(ctx).tenantId, input.id, actor(ctx).userId, actor(ctx).email);
    return { id: input.id, deleted: true };
  }

  async function fileInBin(ctx: EngineContext, entityType: SalesEntityType, row: Record<string, unknown> & { id: string }): Promise<void> {
    try {
      await deps.recycle?.({
        tenantId: actor(ctx).tenantId,
        module: moduleName(entityType),
        recordId: row.id,
        recordSnapshot: row,
        deletedBy: actor(ctx).userId,
      });
    } catch (err) {
      // The transport's own text (a host, a port, an errno, a stack) is for the
      // log, not for the person using the product: it means nothing to them and
      // it leaks internal topology. The user gets the cause in human terms and
      // the record id they can quote; the log line carries the detail, joined to
      // the same recordId.
      // eslint-disable-next-line no-console
      console.error(
        JSON.stringify({
          level: 'error',
          service: 'crm-service',
          component: 'recycle-filing',
          message: 'could not file the recycle bin row; the record was not archived',
          code: 'RECYCLE_FILING_FAILED',
          module: moduleName(entityType),
          recordId: row.id,
          cause: err instanceof Error ? err.message : String(err),
        })
      );
      throw new NexusError(
        'RECYCLE_FILING_FAILED',
        'The record was not archived because it could not be filed in the recycle bin. Nothing was changed.',
        502,
        { module: moduleName(entityType), recordId: row.id }
      );
    }
  }

  async function restore(ctx: EngineContext, input: { entityType: SalesEntityType; id: string }): Promise<unknown> {
    return service(input.entityType).restore(actor(ctx).tenantId, input.id);
  }

  async function massUpdate(ctx: EngineContext, input: { entityType: SalesEntityType; ids: string[]; data: Record<string, unknown> }): Promise<{ count: number }> {
    const safeData = filterAllowedFields(input.entityType, input.data);
    if (!Object.keys(safeData).length) {
      throw new ValidationDomainError('NO_VALID_SALES_MASS_UPDATE_FIELDS', 'No valid sales mass update fields provided');
    }

    let count = 0;
    for (const id of input.ids) {
      await update(ctx, { entityType: input.entityType, id, data: safeData });
      count += 1;
    }
    return { count };
  }

  async function massArchive(ctx: EngineContext, input: { entityType: SalesEntityType; ids: string[] }): Promise<{ count: number }> {
    const rows = await deps.repositories[input.entityType].findMany({
      where: { tenantId: actor(ctx).tenantId, id: { in: input.ids } },
    });

    let count = 0;
    for (const row of rows) {
      await fileInBin(ctx, input.entityType, row);
      await service(input.entityType).archive(actor(ctx).tenantId, row.id, actor(ctx).userId, actor(ctx).email);
      count += 1;
    }
    return { count };
  }

  async function convertLead(ctx: EngineContext, input: { leadId: string; data: Record<string, unknown> }): Promise<unknown> {
    return deps.leads.convert(actor(ctx).tenantId, input.leadId, input.data);
  }

  async function checkLeadDuplicates(ctx: EngineContext, input: { leadId: string }): Promise<Array<Record<string, unknown> & { id: string }>> {
    const lead = await deps.leads.get(actor(ctx).tenantId, input.leadId);
    const duplicates = await deps.leads.findDuplicates(actor(ctx).tenantId, {
      email: typeof lead.email === 'string' ? lead.email : null,
      excludeId: input.leadId,
      phone: typeof lead.phone === 'string' ? lead.phone : null,
      country: typeof lead.country === 'string' ? lead.country : null,
      firstName: typeof lead.firstName === 'string' ? lead.firstName : undefined,
      lastName: typeof lead.lastName === 'string' ? lead.lastName : undefined,
      company: typeof lead.company === 'string' ? lead.company : null,
    });
    return duplicates.filter((item) => item.id !== input.leadId);
  }

  async function moveDealStage(ctx: EngineContext, input: { dealId: string; stageId: string; loss?: { reason: string; detail?: string } }): Promise<unknown> {
    const { tenantId } = actor(ctx);
    return input.loss ? deps.deals.moveStage(tenantId, input.dealId, input.stageId, input.loss)
      : deps.deals.moveStage(tenantId, input.dealId, input.stageId);
  }

  async function markDealWon(ctx: EngineContext, input: { dealId: string }): Promise<unknown> {
    return deps.deals.markWon(actor(ctx).tenantId, input.dealId);
  }

  async function markDealLost(ctx: EngineContext, input: { dealId: string; reason: string; detail?: string }): Promise<unknown> {
    return deps.deals.markLost(actor(ctx).tenantId, input.dealId, input.reason, input.detail);
  }

  return {
    create,
    get,
    update,
    archive,
    restore,
    massUpdate,
    massArchive,
    convertLead,
    checkLeadDuplicates,
    moveDealStage,
    markDealWon,
    markDealLost,
  };
}
