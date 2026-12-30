import { computeBlindIndex } from '@nexus/security';
import { canonicalFields } from '../lib/phone.js';
import { ValidationDomainError, type EngineContext } from '@nexus/domain-core';
import { checkPermission, NexusError } from '@nexus/service-utils';

export type CustomerEntityType = 'contact' | 'account';

type CustomerModuleService = {
  assertArchivable?: (tenantId: string, id: string) => Promise<void>;
  create: (tenantId: string, data: Record<string, unknown>, userId?: string, userName?: string) => Promise<unknown>;
  get: (tenantId: string, id: string) => Promise<Record<string, unknown>>;
  update: (tenantId: string, id: string, updates: Record<string, unknown>, userId?: string, userName?: string, roles?: string[], ifMatch?: string) => Promise<unknown>;
  archive: (tenantId: string, id: string, deletedBy?: string, deletedByName?: string) => Promise<unknown>;
  restore: (tenantId: string, id: string) => Promise<unknown>;
};

type CustomerRecordSnapshot = Record<string, unknown> & { id: string };

type CustomerRepository = {
  findFirst(args: unknown): Promise<CustomerRecordSnapshot | null>;
  findMany(args: unknown): Promise<CustomerRecordSnapshot[]>;
};

type LeadRepository = {
  findMany(args: unknown): Promise<Array<{ id: string; firstName: string; lastName: string; email: string | null }>>;
};

export type CustomerRecordsUseCaseDeps = {
  services: Record<CustomerEntityType, CustomerModuleService>;
  repositories: Record<CustomerEntityType, CustomerRepository>;
  leadRepository?: LeadRepository;
  recycle?: (input: {
    tenantId: string;
    module: 'contacts' | 'accounts';
    recordId: string;
    recordSnapshot: CustomerRecordSnapshot;
    deletedBy: string;
  }) => Promise<void>;
};

export type CustomerMassUpdateInput = {
  entityType: CustomerEntityType;
  ids: string[];
  data: Record<string, unknown>;
};

export type CustomerMassArchiveInput = {
  entityType: CustomerEntityType;
  ids: string[];
};

export type CustomerDuplicateResult = {
  id: string;
  type: string;
  name: string;
  email?: string;
  score: number;
};

const ALLOWED_MASS_UPDATE_FIELDS: Record<CustomerEntityType, string[]> = {
  contact: ['ownerId', 'tags', 'customFields', 'isActive', 'doNotEmail', 'doNotCall', 'country', 'city', 'department'],
  account: [
    'ownerId',
    'tags',
    'customFields',
    'status',
    'type',
    'tier',
    'industry',
    'territoryId',
    'riskLevel',
    'healthScore',
    'lifecycleStage',
  ],
};

function actor(ctx: EngineContext) {
  return ctx.audit.actor;
}

function filterAllowedFields(entityType: CustomerEntityType, data: Record<string, unknown>): Record<string, unknown> {
  const allowed = ALLOWED_MASS_UPDATE_FIELDS[entityType];
  return Object.fromEntries(Object.entries(data).filter(([key]) => allowed.includes(key)));
}

function moduleName(entityType: CustomerEntityType): 'contacts' | 'accounts' {
  return entityType === 'contact' ? 'contacts' : 'accounts';
}

// When no finance policy has been set the CRM account limit is authoritative.
// A salesperson able to edit account names cannot set their own credit ceiling.
function canSetCredit(ctx: EngineContext) {
  const grants = actor(ctx).permissions ?? [];
  return checkPermission(grants, 'billing:credit:all') && checkPermission(grants, 'invoices:update:all');
}

function refuseCreditEdit(): never {
  throw new NexusError('CREDIT_PERMISSION_REQUIRED', 'A finance manager must change account credit terms.', 403);
}

export function createCustomerRecordsUseCase(deps: CustomerRecordsUseCaseDeps) {
  async function create(ctx: EngineContext, input: { entityType: CustomerEntityType; data: Record<string, unknown> }): Promise<unknown> {
    if (input.entityType === 'account' && input.data.creditLimit !== undefined && !canSetCredit(ctx)) {
      refuseCreditEdit();
    }
    return deps.services[input.entityType].create(actor(ctx).tenantId, input.data, actor(ctx).userId, actor(ctx).displayName ?? actor(ctx).email);
  }

  async function update(ctx: EngineContext, input: { ifMatch?: string; entityType: CustomerEntityType; id: string; data: Record<string, unknown> }): Promise<unknown> {
    if (input.entityType === 'account' && !canSetCredit(ctx)) {
      if (input.data.creditLimit !== undefined) refuseCreditEdit();
      if (input.data.currency !== undefined) {
        const current = await deps.repositories.account.findFirst({
          where: { tenantId: actor(ctx).tenantId, id: input.id },
          select: { id: true, creditLimit: true, currency: true },
        });
        if (current?.creditLimit != null && input.data.currency !== current.currency) refuseCreditEdit();
      }
    }
    return deps.services[input.entityType].update(actor(ctx).tenantId, input.id, input.data, actor(ctx).userId, actor(ctx).email, actor(ctx).roles ?? [], ...(input.ifMatch === undefined ? [] : [input.ifMatch] as [string]));
  }

  async function get(ctx: EngineContext, input: { entityType: CustomerEntityType; id: string }): Promise<Record<string, unknown>> {
    return deps.services[input.entityType].get(actor(ctx).tenantId, input.id);
  }

  async function archive(ctx: EngineContext, input: { entityType: CustomerEntityType; id: string }): Promise<{ id: string; deleted: true }> {
    const row = await deps.repositories[input.entityType].findFirst({
      where: { id: input.id, tenantId: actor(ctx).tenantId },
    });
    // File the bin row first, then archive. If the bin write fails the archive
    // does not happen and the user is told why; the reverse order is what made
    // every archive look successful while the Recycle Bin stayed empty. The two
    // writes cannot be atomic across services, so this is the order whose
    // half-finished state is harmless: a bin row for a still-live record is
    // visible and cleanable, an archived record with no bin row is not.
    if (row) await fileInBin(ctx, input.entityType, row);
    await deps.services[input.entityType].archive(actor(ctx).tenantId, input.id, actor(ctx).userId, actor(ctx).email);
    return { id: input.id, deleted: true };
  }

  async function fileInBin(ctx: EngineContext, entityType: CustomerEntityType, row: CustomerRecordSnapshot): Promise<void> {
    // Reject known-ineligible records before sending a recycle snapshot.
    // The account service checks again under a row lock before archiving.
    await deps.services[entityType].assertArchivable?.(actor(ctx).tenantId, row.id);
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

  async function restore(ctx: EngineContext, input: { entityType: CustomerEntityType; id: string }): Promise<unknown> {
    return deps.services[input.entityType].restore(actor(ctx).tenantId, input.id);
  }

  async function massUpdate(ctx: EngineContext, input: CustomerMassUpdateInput): Promise<{ count: number }> {
    const safeData = filterAllowedFields(input.entityType, input.data);
    if (!Object.keys(safeData).length) {
      throw new ValidationDomainError('NO_VALID_CUSTOMER_MASS_UPDATE_FIELDS', 'No valid customer mass update fields provided');
    }

    let count = 0;
    for (const id of input.ids) {
      await deps.services[input.entityType].update(actor(ctx).tenantId, id, safeData, actor(ctx).userId, actor(ctx).email, actor(ctx).roles ?? []);
      count += 1;
    }
    return { count };
  }

  async function massArchive(ctx: EngineContext, input: CustomerMassArchiveInput): Promise<{ count: number }> {
    const rows = await deps.repositories[input.entityType].findMany({
      where: { tenantId: actor(ctx).tenantId, id: { in: input.ids } },
    });

    let count = 0;
    for (const row of rows) {
      // Same order as a single archive: the bin row first, so a filing failure
      // stops the row from being archived instead of losing its recovery path.
      await fileInBin(ctx, input.entityType, row);
      await deps.services[input.entityType].archive(actor(ctx).tenantId, row.id, actor(ctx).userId, actor(ctx).email);
      count += 1;
    }

    return { count };
  }

  async function checkPersonDuplicates(
    ctx: EngineContext,
    input: { type: 'contact' | 'lead'; email?: string; phone?: string; country?: string; firstName?: string; lastName?: string }
  ): Promise<CustomerDuplicateResult[]> {
    const results: CustomerDuplicateResult[] = [];
    const repository = input.type === 'contact' ? deps.repositories.contact : deps.leadRepository;
    if (!repository) return results;

    if (input.email) {
      const matches = await repository.findMany({
        where: {
          tenantId: actor(ctx).tenantId, deletedAt:null,
          ...(input.type === 'contact' ? {OR:[
            {emailHash:computeBlindIndex(input.email)},
            {emailHash:null,email:{equals:input.email,mode:'insensitive'}},
          ]} : {email:{equals:input.email,mode:'insensitive'}}),
        },
        take: 5,
        select: { id: true, firstName: true, lastName: true, email: true },
      }) as Array<{ id: string; firstName: string; lastName: string; email: string | null }>;
      for (const match of matches) {
        results.push({
          id: match.id,
          type: input.type.toUpperCase(),
          name: `${match.firstName} ${match.lastName}`,
          email: match.email ?? undefined,
          score: 95,
        });
      }
    }

    const tenantId = actor(ctx).tenantId;
    const hash = input.phone && canonicalFields(tenantId, input, input.type === 'contact').phoneHash;
    if (hash && results.length < 3) {
      const matches = await repository.findMany({
        where: {
          tenantId, deletedAt: null,
          ...(input.type === 'contact' ? { OR: [{ phoneHash: hash }, { mobileHash: hash }] } : { phoneHash: hash }),
        },
        take: 3,
        select: { id: true, firstName: true, lastName: true, email: true },
      }) as Array<{ id: string; firstName: string; lastName: string; email: string | null }>;
      for (const match of matches) {
        if (!results.find((item) => item.id === match.id)) {
          results.push({
            id: match.id,
            type: input.type.toUpperCase(),
            name: `${match.firstName} ${match.lastName}`,
            email: match.email ?? undefined,
            score: 80,
          });
        }
      }
    }

    if (input.firstName && input.lastName && results.length < 3) {
      const matches = await repository.findMany({
        where: {
          tenantId: actor(ctx).tenantId, deletedAt:null,
          firstName: { equals: input.firstName, mode: 'insensitive' },
          lastName: { equals: input.lastName, mode: 'insensitive' },
        },
        take: 3,
        select: { id: true, firstName: true, lastName: true, email: true },
      }) as Array<{ id: string; firstName: string; lastName: string; email: string | null }>;
      for (const match of matches) {
        if (!results.find((item) => item.id === match.id)) {
          results.push({
            id: match.id,
            type: input.type.toUpperCase(),
            name: `${match.firstName} ${match.lastName}`,
            email: match.email ?? undefined,
            score: 70,
          });
        }
      }
    }

    return results;
  }

  async function checkAccountDuplicates(ctx: EngineContext, input: { accountId: string }): Promise<CustomerRecordSnapshot[]> {
    const account = await deps.services.account.get(actor(ctx).tenantId, input.accountId);
    const accountName = typeof account.name === 'string' ? account.name.trim() : '';
    const website = typeof account.website === 'string' ? account.website : null;
    const websiteHost = website ? website.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0] : null;
    const possibleSignals: Array<Record<string, unknown> | null> = [
      typeof account.code === 'string' && account.code ? { code: account.code } : null,
      typeof account.taxId === 'string' && account.taxId ? { taxId: account.taxId } : null,
      typeof account.vatNumber === 'string' && account.vatNumber ? { vatNumber: account.vatNumber } : null,
      typeof account.email === 'string' && account.email ? { email: account.email } : null,
      typeof account.phone === 'string' && account.phone ? { phone: account.phone } : null,
      websiteHost ? { website: { contains: websiteHost, mode: 'insensitive' as const } } : null,
      accountName ? { name: { equals: accountName, mode: 'insensitive' as const } } : null,
    ];
    const or = possibleSignals.filter((value): value is Record<string, unknown> => value !== null);

    if (or.length === 0) return [];
    return deps.repositories.account.findMany({
      where: {
        tenantId: actor(ctx).tenantId,
        id: { not: input.accountId },
        deletedAt: null,
        OR: or,
      },
      select: {
        id: true,
        code: true,
        name: true,
        website: true,
        email: true,
        phone: true,
        taxId: true,
        vatNumber: true,
        city: true,
        country: true,
        status: true,
        updatedAt: true,
      },
      orderBy: { updatedAt: 'desc' },
      take: 25,
    });
  }

  return { create, update, get, archive, restore, massUpdate, massArchive, checkPersonDuplicates, checkAccountDuplicates };
}
