import { activityEventScope, recordActivityEvent } from '../lib/activity-events.js';
import { accountCode, reserveAccountCode } from '../lib/account-code.js';
import { recordRevision, revisionFailure } from '../lib/record-revision.js';
import type {
  AccountHealthInsight,
  PaginatedResult,
  TimelineEvent,
} from '@nexus/shared-types';
import { BusinessRuleError, NotFoundError, isTenantScopedClient } from '@nexus/service-utils';
import type {
  AccountListQuery,
  CreateAccountInput,
  UpdateAccountInput,
} from '@nexus/validation';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type {
  Account,
  Contact,
  Deal,
} from '../../../../node_modules/.prisma/crm-client/index.js';
import type { CrmPrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';
import { cachedListRead } from '../lib/read-cache.js';
import { accountQualityScore, updateAccountDataQuality } from '../lib/data-quality.js';
import { enrichAccount } from '../lib/enrichment.engine.js';
import {
  recordFieldChanges,
  recordCreateSnapshot,
  recordSingleChange,
} from '../lib/field-history.js';
import { validateCustomFields } from '../lib/custom-field-validation.js';
import {
  enforceValidationRules,
  applyFieldPermissions,
  maskFieldPermissions,
  mergeForValidation,
} from '../lib/write-guards.js';
import type { ReadAccessContext } from './deals.service.js';

// ─── Types ──────────────────────────────────────────────────────────────────

type AccountListFilters = { customerKind?: 'INDIVIDUAL' | 'ORGANIZATION' } & Omit<AccountListQuery, 'page' | 'limit' | 'sortBy' | 'sortDir' | 'cursor'>;

interface ListPagination {
  page: number;
  limit: number;
  sortBy?: string;
  sortDir: 'asc' | 'desc';
}

// ─── Helpers ────────────────────────────────────────────────────────────────

// Fold complete readable rows, or grouped administrator results, without
// projecting hidden values into totals or dropdown choices.
export function accountPortfolio(hidden: ReadonlySet<string>, industry?: string) {
  const industries = new Set<string>();
  const totals = new Map<string, Prisma.Decimal>();
  const canPrice = !hidden.has('annualRevenue') && !hidden.has('currency');
  let missingCurrency = 0, strategic = 0, activeCount = 0, atRisk = 0;
  return {
    include(row: Pick<Account, 'status' | 'tier' | 'industry' | 'currency' | 'annualRevenue'>, count = 1, priced = 1) {
      if (row.industry && !hidden.has('industry')) industries.add(row.industry);
      if (industry && industry !== row.industry) return false;
      if (row.tier === 'STRATEGIC') strategic += count;
      if (row.status === 'ACTIVE') activeCount += count;
      if (row.status === 'AT_RISK') atRisk += count;
      if (canPrice && row.annualRevenue != null) {
        const code = row.currency?.trim().toUpperCase();
        if (!code || !/^[A-Z]{3}$/.test(code)) missingCurrency += priced;
        else totals.set(code, (totals.get(code) ?? new Prisma.Decimal(0)).plus(row.annualRevenue));
      }
      return true;
    },
    result() {
      return {
        industries: [...industries].sort(),
        revenue: canPrice ? [...totals].sort(([a], [b]) => a.localeCompare(b))
          .map(([currency, amount]) => ({ currency, amount: amount.toFixed() })) : null,
        missingCurrency: canPrice ? missingCurrency : null,
        strategic: hidden.has('tier') ? null : strategic,
        activeCount: hidden.has('status') ? null : activeCount,
        atRisk: hidden.has('status') ? null : atRisk,
      };
    },
  };
}

function buildWhere(
  tenantId: string,
  filters: AccountListFilters
): Prisma.AccountWhereInput {
  const where: Prisma.AccountWhereInput = { tenantId };
  if (filters.ownerId) where.ownerId = filters.ownerId;
  if (filters.type) where.type = filters.type;
  if (filters.tier) where.tier = filters.tier;
  if (filters.status) where.status = filters.status;
  if (filters.customerKind) {
    where.accountKind = filters.customerKind;
    where.AND = [{ status: { not: 'INACTIVE' } }, { deletedAt: null }];
  }
  if (filters.industry) where.industry = filters.industry;
  if (filters.search?.trim()) {
    const q = filters.search.trim();
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { website: { contains: q, mode: 'insensitive' } },
      { email: { contains: q, mode: 'insensitive' } },
    ];
  }
  return where;
}

function resolveSortField(
  sortBy: string | undefined
): keyof Prisma.AccountOrderByWithRelationInput {
  const allowed = new Set(['createdAt', 'updatedAt', 'name', 'annualRevenue']);
  return (
    (sortBy && allowed.has(sortBy) ? sortBy : 'createdAt') as keyof Prisma.AccountOrderByWithRelationInput
  );
}

/**
 * Computes a simple 0–100 health score from signals available on the CRM side
 * (Section 32). The finance-service owns the richer MRR/usage-based scorer;
 * this is the CRM-local fallback returned by `GET /accounts/:id/health`.
 */
function computeHealth(
  account: Account,
  daysSinceLastTouch: number | null
): AccountHealthInsight {
  let score = 70;
  const factors: AccountHealthInsight['factors'] = [];

  if (typeof account.npsScore === 'number') {
    const npsFactor = Math.max(-40, Math.min(40, account.npsScore / 2));
    score += npsFactor;
    factors.push({
      code: 'NPS',
      label: 'Net Promoter Score',
      value: account.npsScore,
      impact: npsFactor > 0 ? 'POSITIVE' : npsFactor < 0 ? 'NEGATIVE' : 'NEUTRAL',
    });
  }

  if (daysSinceLastTouch !== null) {
    const touchPenalty = Math.min(25, Math.max(0, daysSinceLastTouch - 30));
    score -= touchPenalty;
    factors.push({
      code: 'LAST_TOUCH',
      label: 'Days since last customer touch',
      value: daysSinceLastTouch,
      impact: touchPenalty > 15 ? 'NEGATIVE' : touchPenalty > 0 ? 'NEUTRAL' : 'POSITIVE',
    });
  }

  if (account.status === 'AT_RISK') {
    score -= 20;
    factors.push({ code: 'STATUS', label: 'Status', value: 'AT_RISK', impact: 'NEGATIVE' });
  } else if (account.status === 'CHURNED') {
    score = Math.min(score, 20);
    factors.push({ code: 'STATUS', label: 'Status', value: 'CHURNED', impact: 'NEGATIVE' });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const status: AccountHealthInsight['status'] =
    factors.length === 0 ? 'UNKNOWN' : score >= 75 ? 'HEALTHY' : score >= 50 ? 'AT_RISK' : score >= 25 ? 'CHURNING' : 'UNKNOWN';

  return {
    accountId: account.id,
    score,
    status,
    npsScore: account.npsScore,
    daysSinceLastTouch,
    openSupportTickets: null,
    factors,
    computedAt: new Date().toISOString(),
  };
}

// ─── Service Factory ────────────────────────────────────────────────────────

export function validateLifecycle(status: string, stage?: string | null) {
  const lifecycle = stage?.trim().toUpperCase();
  if ((lifecycle === 'CHURNED' && status !== 'CHURNED') ||
      (lifecycle === 'ACTIVE' && (status === 'CHURNED' || status === 'INACTIVE')) ||
      (lifecycle === 'INACTIVE' && status === 'ACTIVE')) {
    throw new BusinessRuleError('Status and lifecycle conflict. To reactivate, set both to Active together.');
  }
}

export function createAccountsService(prisma: CrmPrisma, producer: NexusProducer) {
  async function loadOrThrow(tenantId: string, id: string): Promise<Account> {
    const row = await prisma.account.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError('Account', id);
    return row;
  }

  /**
   * BL-03: validate a proposed `parentAccountId` before it is set/changed so the
   * account hierarchy can never form a cycle (which would cause the hierarchy
   * BFS roll-ups and buying-committee/org features to recurse forever).
   *
   * Rejects when:
   *  - the parent does not exist in this tenant (existence check),
   *  - the parent is the account itself (self-parent — `selfId` supplied),
   *  - the parent is a descendant of the account. Descendants are the transitive
   *    closure of `parentAccountId` (childAccounts), so we walk UP from the
   *    proposed parent via `parentAccountId`; if that ancestor chain reaches
   *    `selfId`, the parent sits below the account and the link would cycle.
   *
   * The walk is bounded by a visited-set and a max-depth guard so an already
   * corrupt (pre-existing cyclic) chain can never spin forever.
   */
  async function assertValidParent(
    tenantId: string,
    parentAccountId: string,
    selfId: string | null
  ): Promise<void> {
    if (selfId && parentAccountId === selfId) {
      throw new BusinessRuleError(
        'An account cannot be its own parent'
      );
    }
    const MAX_DEPTH = 100;
    const visited = new Set<string>();
    let cursor: string | null = parentAccountId;
    let existenceChecked = false;
    for (let depth = 0; cursor && depth < MAX_DEPTH; depth++) {
      if (visited.has(cursor)) {
        // Pre-existing corrupt cycle upstream of the proposed parent; stop.
        break;
      }
      visited.add(cursor);
      const node: { id: string; parentAccountId: string | null } | null =
        await prisma.account.findFirst({
          where: { id: cursor, tenantId },
          select: { id: true, parentAccountId: true },
        });
      if (!node) {
        // The first node in the walk IS the proposed parent — if it is missing
        // the parent doesn't exist / is in another tenant. Deeper nulls just
        // terminate the walk (a broken ancestor ref is not this update's fault).
        if (!existenceChecked) {
          throw new NotFoundError('Account', parentAccountId);
        }
        break;
      }
      existenceChecked = true;
      if (selfId && node.parentAccountId === selfId) {
        throw new BusinessRuleError(
          'Cannot set parent account: the selected parent is a descendant of this account, which would create a circular hierarchy'
        );
      }
      cursor = node.parentAccountId;
    }
  }

  async function assertArchivable(db: Pick<CrmPrisma, 'deal' | 'contact'>, tenantId: string, id: string) {
    if (await db.deal.count({
      where: { accountId: id, tenantId, deletedAt: null, status: { in: ['OPEN', 'WON'] } },
    })) throw new BusinessRuleError('Account cannot be archived while open or won deals are linked');
    if (await db.contact.count({
      where: { accountId: id, tenantId, isActive: true, deletedAt: null },
    })) throw new BusinessRuleError('Account cannot be archived while active contacts are linked');
  }

  return {
    assertArchivable: (tenantId: string, id: string) => assertArchivable(prisma, tenantId, id),

    async listAccounts(
      tenantId: string,
      filters: AccountListFilters,
      pagination: ListPagination,
      access?: ReadAccessContext,
      readable?: (rows: Account[]) => Promise<Account[]>,
      portfolioFields?: ReadonlySet<string>
    ): Promise<PaginatedResult<Account> & { portfolio?: ReturnType<ReturnType<typeof accountPortfolio>['result']> }> {
      // Ownership scope is intersected into the tenant+filter where (additive).
      const where = {
        tenantId,
        AND: [buildWhere(tenantId, filters), access?.ownershipWhere ?? {}],
      } as Prisma.AccountWhereInput;
      const sortField = resolveSortField(pagination.sortBy);
      const orderBy: Prisma.AccountOrderByWithRelationInput = {
        [sortField]: pagination.sortDir,
      };
      const portfolio = portfolioFields && accountPortfolio(portfolioFields, filters.industry);
      const universe = portfolio && filters.industry
        ? { tenantId, AND: [buildWhere(tenantId, { ...filters, industry: undefined }), access?.ownershipWhere ?? {}] }
        : where;
      if (readable) {
        // Sharing rules can inspect arbitrary fields. Apply them before counting
        // or offsetting and retain only the requested page. Never cache across users.
        const page: Account[] = [];
        const offset = (pagination.page - 1) * pagination.limit;
        let total = 0;
        let cursor: string | undefined;
        for (;;) {
          const batch: Account[] = await prisma.account.findMany({
            where: universe, orderBy: [orderBy, { id: pagination.sortDir }], take: 500,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          });
          for (const row of await readable(batch)) {
            if (portfolio && !portfolio.include(row)) continue;
            if (total >= offset && page.length < pagination.limit) page.push(row);
            total++;
          }
          if (batch.length < 500) break;
          cursor = batch[batch.length - 1]!.id;
        }
        const masked = await maskFieldPermissions(prisma, tenantId, 'account', page, access?.roles);
        return { ...toPaginatedResult(masked as Account[], total, pagination.page, pagination.limit),
          ...(portfolio && { portfolio: portfolio.result() }) };
      }
      if (portfolio) {
        // Administrators need no row-by-row sharing checks. Keep the work in
        // PostgreSQL, preserving the tenant and ownership intersection.
        const groups = await prisma.account.groupBy({
          by: ['currency', 'industry', 'status', 'tier'], where: universe,
          _count: { _all: true, annualRevenue: true }, _sum: { annualRevenue: true },
        });
        let total = 0;
        for (const group of groups) {
          if (portfolio.include({ ...group, annualRevenue: group._sum.annualRevenue },
              group._count._all, group._count.annualRevenue)) total += group._count._all;
        }
        const rows = await prisma.account.findMany({
          where, skip: (pagination.page - 1) * pagination.limit, take: pagination.limit,
          orderBy: [orderBy, { id: pagination.sortDir }],
        });
        return { ...toPaginatedResult(rows, total, pagination.page, pagination.limit), portfolio: portfolio.result() };
      }
      // RR-H13: cache-aside; key folds tenant + filters + pagination + ownership
      // scope + roles so RBAC-scoped / field-masked results never leak.
      return cachedListRead(
        'account',
        tenantId,
        { filters, pagination, ownership: access?.ownershipWhere ?? null, roles: access?.roles ?? null },
        async () => {
          const [total, rows] = await Promise.all([
            prisma.account.count({ where }),
            prisma.account.findMany({
              where,
              skip: (pagination.page - 1) * pagination.limit,
              take: pagination.limit,
              orderBy,
            }),
          ]);
          const masked = (await maskFieldPermissions(
            prisma,
            tenantId,
            'account',
            rows as unknown as Record<string, unknown>[],
            access?.roles
          )) as unknown as Account[];
          return toPaginatedResult(masked, total, pagination.page, pagination.limit);
        }
      );
    },

    async getAccountById(tenantId: string, id: string, access?: ReadAccessContext): Promise<Account> {
      const row = await loadOrThrow(tenantId, id);
      return (await maskFieldPermissions(
        prisma,
        tenantId,
        'account',
        row as unknown as Record<string, unknown>,
        access?.roles
      )) as unknown as Account;
    },

    async createAccount(tenantId: string, data: CreateAccountInput): Promise<Account> {
      validateLifecycle(data.status ?? 'ACTIVE', data.lifecycleStage);
      if (data.parentAccountId) {
        // BL-03: existence + cycle guard. No self yet on create, so selfId=null.
        await assertValidParent(tenantId, data.parentAccountId, null);
      }
      // Enforce active validation rules (fail-open: no rules / eval error => allow).
      await enforceValidationRules(prisma, tenantId, 'account', {
        ...data, accountKind: data.accountKind ?? 'ORGANIZATION',
        status: data.status ?? 'ACTIVE', currency: data.currency ?? 'USD',
      });
      // Low-code governance: validate customFields against CustomFieldDefinition (422 on violation).
      await validateCustomFields(prisma, tenantId, 'account', data.customFields);
      const code = (await accountCode(prisma, tenantId, data))?.trim() || null;
      const insert = (db: Pick<CrmPrisma, 'account'>) => db.account.create({
        data: {
          tenantId,
          ownerId: data.ownerId,
          accountKind: data.accountKind ?? 'ORGANIZATION',
          parentAccountId: data.parentAccountId ?? null,
          code,
          name: data.name,
          legalName: data.legalName ?? null,
          tradeName: data.tradeName ?? null,
          website: data.website ?? null,
          phone: data.phone ?? null,
          fax: data.fax ?? null,
          email: data.email ?? null,
          industry: data.industry ?? null,
          subIndustry: data.subIndustry ?? null,
          type: data.type,
          tier: data.tier,
          status: data.status,
          lifecycleStage: data.lifecycleStage ?? null,
          annualRevenue:
            data.annualRevenue !== undefined ? new Prisma.Decimal(data.annualRevenue) : null,
          employeeCount: data.employeeCount ?? null,
          foundedYear: data.foundedYear ?? null,
          country: data.country ?? null,
          city: data.city ?? null,
          address: data.address ?? null,
          zipCode: data.zipCode ?? null,
          linkedInUrl: data.linkedInUrl ?? null,
          description: data.description ?? null,
          sicCode: data.sicCode ?? null,
          naicsCode: data.naicsCode ?? null,
          taxId: data.taxId ?? null,
          vatNumber: data.vatNumber ?? null,
          commercialRegistrationNumber: data.commercialRegistrationNumber ?? null,
          paymentTerms: data.paymentTerms ?? null,
          creditLimit: data.creditLimit !== undefined ? new Prisma.Decimal(data.creditLimit) : null,
          currency: data.currency ?? 'USD',
          priceBookId: data.priceBookId ?? null,
          territoryId: data.territoryId ?? null,
          healthScore: data.healthScore ?? null,
          npsScore: data.npsScore ?? null,
          riskLevel: data.riskLevel ?? null,
          lastActivityAt: data.lastActivityAt ? new Date(data.lastActivityAt) : null,
          billingAddressLine1: data.billingAddressLine1 ?? null,
          billingAddressLine2: data.billingAddressLine2 ?? null,
          billingCity: data.billingCity ?? null,
          billingState: data.billingState ?? null,
          billingPostalCode: data.billingPostalCode ?? null,
          billingCountry: data.billingCountry ?? null,
          billingLatitude: data.billingLatitude ?? null,
          billingLongitude: data.billingLongitude ?? null,
          shippingAddressLine1: data.shippingAddressLine1 ?? null,
          shippingAddressLine2: data.shippingAddressLine2 ?? null,
          shippingCity: data.shippingCity ?? null,
          shippingState: data.shippingState ?? null,
          shippingPostalCode: data.shippingPostalCode ?? null,
          shippingCountry: data.shippingCountry ?? null,
          shippingLatitude: data.shippingLatitude ?? null,
          shippingLongitude: data.shippingLongitude ?? null,
          shippingInstructions: data.shippingInstructions ?? null,
          sameAsBilling: data.sameAsBilling ?? false,
          customFields: data.customFields as Prisma.InputJsonValue,
          tags: data.tags,
        },
      });
      // Legacy tenants may have duplicate historical codes. Serialize new
      // reservations without rewriting their history or blocking other codes.
      const created = code ? await prisma.$transaction(async tx => {
        await reserveAccountCode(tx, tenantId, code);
        return insert(tx);
      }) : await insert(prisma);
      await producer
        .publish(TOPICS.ACCOUNTS, {
          type: 'account.created',
          tenantId,
          payload: {
            id: created.id,
            accountId: created.id,
            name: created.name,
            industry: created.industry ?? undefined,
            website: created.website ?? undefined,
            email: created.email ?? undefined,
            ownerId: created.ownerId,
          },
        })
        .catch(() => undefined);

      // Full history: initial snapshot on CREATE (oldValue=null per tracked field).
      await recordCreateSnapshot(
        prisma,
        tenantId,
        'account',
        created.id,
        created as unknown as Record<string, unknown>,
        created.ownerId,
        'system'
      );

      updateAccountDataQuality(prisma, created.id).catch(() => undefined);

      // Auto-enrichment (fire-and-forget): only when a provider key is configured
      // so we never churn EnrichmentJob rows or block the create otherwise.
      if (process.env.CLEARBIT_API_KEY || process.env.APOLLO_API_KEY) {
        void enrichAccount(prisma, tenantId, created.id, producer).catch(() => undefined);
      }

      return created;
    },

    async updateAccount(
      tenantId: string,
      id: string,
      data: UpdateAccountInput,
      changedBy?: string,
      changedByName?: string,
      roles?: string[],
      ifMatch?: string
    ): Promise<Account> {
      const existing = await loadOrThrow(tenantId, id);
      const revision = recordRevision(existing.updatedAt, ifMatch);
      const oldValues: Record<string, unknown> = {};
      const update: Prisma.AccountUpdateInput = {};
      if (data.code !== undefined && data.code !== existing.code) {
        throw new BusinessRuleError('Issued account codes cannot be changed.');
      }
      if (data.name !== undefined) { update.name = data.name; oldValues.name = existing.name; }
      if (data.accountKind !== undefined) { update.accountKind = data.accountKind; oldValues.accountKind = existing.accountKind; }
      if (data.ownerId !== undefined) { update.ownerId = data.ownerId; oldValues.ownerId = existing.ownerId; }
      if (data.parentAccountId !== undefined) {
        if (data.parentAccountId) {
          // BL-03: reject self-parent and any parent that is a descendant of
          // this account (would create a circular hierarchy), plus keep the
          // existing existence/tenant check.
          await assertValidParent(tenantId, data.parentAccountId, id);
        }
        update.parentAccount = data.parentAccountId
          ? { connect: { id: data.parentAccountId } }
          : { disconnect: true };
      }
      if (data.website !== undefined) { update.website = data.website; oldValues.website = existing.website; }
      if (data.phone !== undefined) { update.phone = data.phone; oldValues.phone = existing.phone; }
      if (data.fax !== undefined) { update.fax = data.fax; oldValues.fax = existing.fax; }
      if (data.email !== undefined) { update.email = data.email; oldValues.email = existing.email; }
      if (data.industry !== undefined) { update.industry = data.industry; oldValues.industry = existing.industry; }
      if (data.legalName !== undefined) { update.legalName = data.legalName; oldValues.legalName = existing.legalName; }
      if (data.tradeName !== undefined) { update.tradeName = data.tradeName; oldValues.tradeName = existing.tradeName; }
      if (data.subIndustry !== undefined) { update.subIndustry = data.subIndustry; oldValues.subIndustry = existing.subIndustry; }
      if (data.type !== undefined) { update.type = data.type; oldValues.type = existing.type; }
      if (data.tier !== undefined) { update.tier = data.tier; oldValues.tier = existing.tier; }
      if (data.status !== undefined) { update.status = data.status; oldValues.status = existing.status; }
      if (data.lifecycleStage !== undefined) { update.lifecycleStage = data.lifecycleStage; oldValues.lifecycleStage = existing.lifecycleStage; }
      if (data.annualRevenue !== undefined) {
        update.annualRevenue = data.annualRevenue === null ? null : new Prisma.Decimal(data.annualRevenue);
        oldValues.annualRevenue = existing.annualRevenue;
      }
      if (data.employeeCount !== undefined) { update.employeeCount = data.employeeCount; oldValues.employeeCount = existing.employeeCount; }
      if (data.foundedYear !== undefined) { update.foundedYear = data.foundedYear; oldValues.foundedYear = existing.foundedYear; }
      if (data.country !== undefined) { update.country = data.country; oldValues.country = existing.country; }
      if (data.city !== undefined) { update.city = data.city; oldValues.city = existing.city; }
      if (data.address !== undefined) { update.address = data.address; oldValues.address = existing.address; }
      if (data.zipCode !== undefined) { update.zipCode = data.zipCode; oldValues.zipCode = existing.zipCode; }
      if (data.linkedInUrl !== undefined) { update.linkedInUrl = data.linkedInUrl; oldValues.linkedInUrl = existing.linkedInUrl; }
      if (data.description !== undefined) { update.description = data.description; oldValues.description = existing.description; }
      if (data.sicCode !== undefined) { update.sicCode = data.sicCode; oldValues.sicCode = existing.sicCode; }
      if (data.naicsCode !== undefined) { update.naicsCode = data.naicsCode; oldValues.naicsCode = existing.naicsCode; }
      if (data.taxId !== undefined) { update.taxId = data.taxId; oldValues.taxId = existing.taxId; }
      if (data.vatNumber !== undefined) { update.vatNumber = data.vatNumber; oldValues.vatNumber = existing.vatNumber; }
      if (data.commercialRegistrationNumber !== undefined) { update.commercialRegistrationNumber = data.commercialRegistrationNumber; oldValues.commercialRegistrationNumber = existing.commercialRegistrationNumber; }
      if (data.paymentTerms !== undefined) { update.paymentTerms = data.paymentTerms; oldValues.paymentTerms = existing.paymentTerms; }
      if (data.creditLimit !== undefined) { update.creditLimit = new Prisma.Decimal(data.creditLimit); oldValues.creditLimit = existing.creditLimit; }
      if (data.currency !== undefined) { update.currency = data.currency; oldValues.currency = existing.currency; }
      if (data.priceBookId !== undefined) { update.priceBookId = data.priceBookId; oldValues.priceBookId = existing.priceBookId; }
      if (data.territoryId !== undefined) { update.territoryId = data.territoryId; oldValues.territoryId = existing.territoryId; }
      if (data.healthScore !== undefined) { update.healthScore = data.healthScore; oldValues.healthScore = existing.healthScore; }
      if (data.npsScore !== undefined) { update.npsScore = data.npsScore; oldValues.npsScore = existing.npsScore; }
      if (data.riskLevel !== undefined) { update.riskLevel = data.riskLevel; oldValues.riskLevel = existing.riskLevel; }
      if (data.lastActivityAt !== undefined) { update.lastActivityAt = data.lastActivityAt ? new Date(data.lastActivityAt) : null; oldValues.lastActivityAt = existing.lastActivityAt; }
      if (data.billingAddressLine1 !== undefined) { update.billingAddressLine1 = data.billingAddressLine1; oldValues.billingAddressLine1 = existing.billingAddressLine1; }
      if (data.billingAddressLine2 !== undefined) { update.billingAddressLine2 = data.billingAddressLine2; oldValues.billingAddressLine2 = existing.billingAddressLine2; }
      if (data.billingCity !== undefined) { update.billingCity = data.billingCity; oldValues.billingCity = existing.billingCity; }
      if (data.billingState !== undefined) { update.billingState = data.billingState; oldValues.billingState = existing.billingState; }
      if (data.billingPostalCode !== undefined) { update.billingPostalCode = data.billingPostalCode; oldValues.billingPostalCode = existing.billingPostalCode; }
      if (data.billingCountry !== undefined) { update.billingCountry = data.billingCountry; oldValues.billingCountry = existing.billingCountry; }
      if (data.billingLatitude !== undefined) { update.billingLatitude = data.billingLatitude; oldValues.billingLatitude = existing.billingLatitude; }
      if (data.billingLongitude !== undefined) { update.billingLongitude = data.billingLongitude; oldValues.billingLongitude = existing.billingLongitude; }
      if (data.shippingAddressLine1 !== undefined) { update.shippingAddressLine1 = data.shippingAddressLine1; oldValues.shippingAddressLine1 = existing.shippingAddressLine1; }
      if (data.shippingAddressLine2 !== undefined) { update.shippingAddressLine2 = data.shippingAddressLine2; oldValues.shippingAddressLine2 = existing.shippingAddressLine2; }
      if (data.shippingCity !== undefined) { update.shippingCity = data.shippingCity; oldValues.shippingCity = existing.shippingCity; }
      if (data.shippingState !== undefined) { update.shippingState = data.shippingState; oldValues.shippingState = existing.shippingState; }
      if (data.shippingPostalCode !== undefined) { update.shippingPostalCode = data.shippingPostalCode; oldValues.shippingPostalCode = existing.shippingPostalCode; }
      if (data.shippingCountry !== undefined) { update.shippingCountry = data.shippingCountry; oldValues.shippingCountry = existing.shippingCountry; }
      if (data.shippingLatitude !== undefined) { update.shippingLatitude = data.shippingLatitude; oldValues.shippingLatitude = existing.shippingLatitude; }
      if (data.shippingLongitude !== undefined) { update.shippingLongitude = data.shippingLongitude; oldValues.shippingLongitude = existing.shippingLongitude; }
      if (data.shippingInstructions !== undefined) { update.shippingInstructions = data.shippingInstructions; oldValues.shippingInstructions = existing.shippingInstructions; }
      if (data.sameAsBilling !== undefined) { update.sameAsBilling = data.sameAsBilling; oldValues.sameAsBilling = existing.sameAsBilling; }
      if (data.customFields !== undefined) {
        update.customFields = data.customFields as Prisma.InputJsonValue;
        oldValues.customFields = existing.customFields;
      }
      if (data.tags !== undefined) { update.tags = data.tags; oldValues.tags = existing.tags; }

      const validate = async (db: CrmPrisma) => {
        const permResult = await applyFieldPermissions(db, tenantId, 'account', update as Record<string, unknown>, roles);
        const safeUpdate = permResult.update as Prisma.AccountUpdateInput;
        await enforceValidationRules(
          db, tenantId, 'account',
          mergeForValidation(existing as Record<string, unknown>, safeUpdate as Record<string, unknown>)
        );
        return { permResult, safeUpdate };
      };
      // Only local policy reads share this tenant binding. Custom fields can consult metadata over HTTP.
      const { permResult, safeUpdate } = isTenantScopedClient(prisma)
        ? await prisma.$transaction(tx => validate(tx as unknown as CrmPrisma))
        : await validate(prisma);

      await validateCustomFields(prisma,tenantId,'account',safeUpdate.customFields===undefined?existing.customFields:safeUpdate.customFields);

      const candidate = { ...existing, ...permResult.update } as Account;
      validateLifecycle(candidate.status, candidate.lifecycleStage);
      if (existing.status === 'CHURNED' && candidate.status === 'ACTIVE' &&
          String(permResult.update.lifecycleStage).trim().toUpperCase() !== 'ACTIVE') {
        throw new BusinessRuleError('To reactivate, set both status and lifecycle to Active together.');
      }
      // If-Match binds this merged record to the exact row revision. Save its
      // score atomically instead of rereading the account and writing a second
      // update/outbox event. Without a revision, another edit can race our read.
      if (ifMatch !== undefined) {
        safeUpdate.dataQualityScore = accountQualityScore(candidate as Record<string, unknown>);
      }
      const ownerChanged = candidate.ownerId !== existing.ownerId;
      const where = { id, tenantId, ...revision,
        ...(ownerChanged ? { ownerId: existing.ownerId } : {}),
        ...(safeUpdate.status !== undefined || safeUpdate.lifecycleStage !== undefined
          ? { status: existing.status, lifecycleStage: existing.lifecycleStage } : {}) };
      const updated = await (ownerChanged ? activityEventScope.run(true, () => prisma.$transaction(async tx => {
        const row = await tx.account.update({ where, data: safeUpdate });
        const pending = await tx.activity.count({where:{tenantId,accountId:id,deletedAt:null,
          status:{in:['PLANNED','IN_PROGRESS','DEFERRED']}}});
        const task = await tx.activity.create({data:{
          tenantId, ownerId:row.ownerId, accountId:id, type:'TASK',
          subject:'Review account handoff and confirm next steps',
          description:`Review the previous owner's commitments. Open actions at transfer: ${pending}.`,
          dueDate:new Date(Date.now()+86400000), customFields:{previousOwnerId:existing.ownerId, handoff:true},
        }});
        await recordActivityEvent(tx,task,'activity.created');
        await tx.outboxMessage.create({data:{
          tenantId, topic:TOPICS.NOTIFICATIONS, eventType:'notification.requested', aggregateId:task.id, key:id,
          // The relay builds the Kafka envelope from headers, not row columns.
          headers:{tenantId, eventType:'notification.requested', source:'crm-service'},
          payload:{channel:'in_app',recipientId:row.ownerId, notificationType:'account.assigned',
            title:'Account assigned to you',body:`Review the handoff task and ${pending} open actions.`,
            entityType:'account',entityId:id,actionUrl:'/accounts/'+id, metadata:{taskId:task.id}},
        }});
        return row;
      })) : prisma.account.update({where,data:safeUpdate})).catch(error => revisionFailure(error, ifMatch));
      if (changedBy) {
        await recordFieldChanges(prisma, tenantId, 'account', id, oldValues, data as Record<string, unknown>, changedBy, changedByName);
      }
      await producer
        .publish(TOPICS.ACCOUNTS, {
          type: 'account.updated',
          tenantId,
          payload: {
            id: updated.id,
            accountId: updated.id,
            name: updated.name,
            industry: updated.industry ?? undefined,
            website: updated.website ?? undefined,
            ownerId: updated.ownerId,
            changedFields: Object.keys(oldValues),
          },
        })
        .catch(() => undefined);
      if (ifMatch === undefined) updateAccountDataQuality(prisma, id).catch(() => undefined);
      return updated;
    },

    /**
     * Soft-deletes an account. Refuses when open (non-lost/dormant) deals or active
     * contacts reference it; callers should reassign first.
     */
    async deleteAccount(
      tenantId: string,
      id: string,
      deletedBy?: string,
      deletedByName?: string
    ): Promise<void> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.deletedAt) return;
      await prisma.$transaction(async tx => {
        // A linked-record restore uses this same parent lock before it can
        // reactivate a contact or deal. Check dependencies only after locking.
        await tx.$executeRaw`SELECT id FROM "Account" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
        await assertArchivable(tx, tenantId, id);
        await tx.account.update({
          where: { id, tenantId, ownerId: existing.ownerId, deletedAt: null, archiveHeldAt: null },
          data: { deletedAt: new Date(), deletedBy: deletedBy ?? null, deletedByName: deletedByName ?? null },
        });
      });
      await recordSingleChange(
        prisma,
        tenantId,
        'account',
        id,
        'status',
        existing.status,
        'archived',
        existing.ownerId,
        'system'
      );
      await producer
        .publish(TOPICS.ACCOUNTS, {
          type: 'account.archived',
          tenantId,
          payload: {
            accountId: existing.id,
            name: existing.name,
            ownerId: existing.ownerId,
          },
        })
        .catch(() => undefined);
    },

    async restoreAccount(tenantId: string, id: string, ownerId?: string): Promise<Account> {
      const result = await prisma.account.updateMany({
        where: { id, tenantId, deletedAt: { not: null }, archiveHeldAt: null, ...(ownerId !== undefined && { ownerId }) },
        data: { deletedAt: null, deletedBy: null, deletedByName: null },
      });
      if (result.count === 0) throw new NotFoundError('Account', id);
      const restored = await prisma.account.findFirstOrThrow({ where: { id, tenantId } });
      await recordSingleChange(
        prisma,
        tenantId,
        'account',
        id,
        'status',
        'archived',
        restored.status,
        restored.ownerId,
        'system'
      );
      await producer
        .publish(TOPICS.ACCOUNTS, {
          type: 'account.restored',
          tenantId,
          payload: {
            accountId: restored.id,
            name: restored.name,
            ownerId: restored.ownerId,
          },
        })
        .catch(() => undefined);
      return restored;
    },

    async listAccountContacts(
      tenantId: string,
      id: string,
      pagination: { page: number; limit: number; search?: string }
    ): Promise<PaginatedResult<Contact>> {
      await loadOrThrow(tenantId, id);
      const where: Prisma.ContactWhereInput = { accountId: id, tenantId };
      if (pagination.search?.trim()) {
        const q = pagination.search.trim();
        where.OR = [
          { firstName: { contains: q, mode: 'insensitive' } },
          { lastName: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
        ];
      }
      const [total, rows] = await Promise.all([
        prisma.contact.count({ where }),
        prisma.contact.findMany({
          where,
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return toPaginatedResult(rows, total, pagination.page, pagination.limit);
    },

    async listAccountDeals(
      tenantId: string,
      id: string,
      pagination: {
        page: number;
        limit: number;
        status?: 'OPEN' | 'WON' | 'LOST' | 'DORMANT';
        pipelineId?: string;
      }
    ): Promise<PaginatedResult<Deal>> {
      await loadOrThrow(tenantId, id);
      const where: Prisma.DealWhereInput = { accountId: id, tenantId };
      if (pagination.status) where.status = pagination.status;
      else where.status = { not: 'DORMANT' };
      if (pagination.pipelineId) where.pipelineId = pagination.pipelineId;

      const [total, rows] = await Promise.all([
        prisma.deal.count({ where }),
        prisma.deal.findMany({
          where,
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return toPaginatedResult(rows, total, pagination.page, pagination.limit);
    },

    async getAccountTimeline(
      tenantId: string,
      id: string,
      pagination: { page: number; limit: number }
    ): Promise<PaginatedResult<TimelineEvent>> {
      await loadOrThrow(tenantId, id);
      const [activities, notes] = await Promise.all([
        prisma.activity.findMany({
          where: { accountId: id, tenantId },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.note.findMany({
          where: { accountId: id, tenantId },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      const events: TimelineEvent[] = [
        ...activities.map<TimelineEvent>((a) => ({
          id: `activity:${a.id}`,
          type: 'ACTIVITY',
          at: a.createdAt.toISOString(),
          title: `${a.type}: ${a.subject}`,
          description: a.description ?? undefined,
          actorId: a.ownerId,
          metadata: { status: a.status, priority: a.priority, dueDate: a.dueDate?.toISOString() },
        })),
        ...notes.map<TimelineEvent>((n) => ({
          id: `note:${n.id}`,
          type: 'NOTE',
          at: n.createdAt.toISOString(),
          title: n.isPinned ? 'Pinned note' : 'Note',
          description: n.content,
          actorId: n.authorId,
          metadata: { isPinned: n.isPinned },
        })),
      ];
      events.sort((a, b) => (a.at < b.at ? 1 : -1));
      const total = events.length;
      const slice = events.slice(
        (pagination.page - 1) * pagination.limit,
        pagination.page * pagination.limit
      );
      return toPaginatedResult(slice, total, pagination.page, pagination.limit);
    },

    async getAccountHealth(tenantId: string, id: string): Promise<AccountHealthInsight> {
      const account = await loadOrThrow(tenantId, id);
      const latest = await prisma.activity.findFirst({
        where: { accountId: id, tenantId, status: 'COMPLETED', type:{in:['CALL','EMAIL','MEETING','DEMO','LUNCH','CONFERENCE','FOLLOW_UP','PROPOSAL','NEGOTIATION']} },
        orderBy: { createdAt: 'desc' },
      });
      const daysSince = latest
        ? Math.floor((Date.now() - latest.createdAt.getTime()) / (1000 * 60 * 60 * 24))
        : null;
      return computeHealth(account, daysSince);
    },
  };
}

export type AccountsService = ReturnType<typeof createAccountsService>;
