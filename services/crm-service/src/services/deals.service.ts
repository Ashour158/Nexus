import { filterReadableRecords } from '../lib/sharing.js';
import { regulated, requireRegulatedReview } from '../lib/regulated-review.js';
import { validateCustomFields } from '../lib/custom-field-validation.js';
import { recordRevision, revisionFailure } from '../lib/record-revision.js';
import { lockRestorableAccount } from '../lib/archive-parent.js';
import { requireStageEvidence } from '../lib/stage-evidence.js';
import { effectiveProbability, deriveForecastCategory, forecastOpenWhere } from '../lib/forecast-rollup.service.js';
import type { PaginatedResult, TimelineEvent } from '@nexus/shared-types';
import {
  BusinessRuleError,
  ConflictError,
  NexusError,
  NotFoundError,
} from '@nexus/service-utils';
import type {
  CreateDealInput,
  MeddicicDataInput,
  UpdateDealInput,
} from '@nexus/validation';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type {
  Deal,
  DealContact,
} from '../../../../node_modules/.prisma/crm-client/index.js';
import type { CrmPrisma } from '../prisma.js';
import { recordFieldChanges, recordCreateSnapshot } from '../lib/field-history.js';
import { toPaginatedResult } from '@nexus/shared-types';
import { updateDealDataQuality } from '../lib/data-quality.js';
import { computeDealHealth, deriveMeddicGaps } from '../lib/deal-health.engine.js';
import { scoreDeal } from '../lib/ai/scoring.service.js';
import { assertValidStageTransition } from '../lib/blueprint-client.js';
import { cachedListRead } from '../lib/read-cache.js';
import { assignTerritory, isTerritoryRoutingEnabled } from '../lib/territory-client.js';
import {
  enforceValidationRules,
  applyFieldPermissions,
  maskFieldPermissions,
  mergeForValidation,
} from '../lib/write-guards.js';

export { deriveForecastCategory } from '../lib/forecast-rollup.service.js';

/**
 * Stage → outcome reconciliation (BL-05). A deal's outcome has ONE canonical
 * source of truth: `status` + `actualCloseDate`. The stage's `isWon`/`isLost`
 * flags DRIVE that status, so landing in a terminal stage must also close the
 * deal, and leaving one must reopen it.
 *
 * WHY THIS IS SHARED: `moveDealToStage` and `updateDeal` can BOTH change
 * `stageId`, but only the former reconciled status — so a generic
 * `PATCH /deals/:id { stageId: <Closed Won> }` parked deals in a won/lost stage
 * while leaving `status: 'OPEN'` and `actualCloseDate: null`. Downstream engines
 * then disagreed about the same records (funnel read the stage and saw wins;
 * win/loss read the status and saw none; commissions never got a `deal.won`).
 * Both paths now derive the patch here so they cannot drift apart again.
 *
 * Returns the field patch to merge into the update, plus which close-lifecycle
 * event (if any) the caller must publish AFTER the write succeeds.
 */
export function deriveStageOutcomeReconciliation(
  stage: { isWon?: boolean | null; isLost?: boolean | null; probability?: number | null },
  existing: { status: string; lostReason?: string | null },
  lossReason?: string | null
): {
  patch: Record<string, unknown>;
  transition: 'won' | 'lost' | 'reopen' | null;
} {
  const patch: Record<string, unknown> = { stageEnteredAt: new Date() };
  if ((stage.isWon && existing.status === 'LOST') || (stage.isLost && existing.status === 'WON')) {
    throw new BusinessRuleError('Reopen this deal before changing its outcome.');
  }

  if (stage.isWon) {
    patch.status = 'WON';
    patch.actualCloseDate = new Date();
    patch.probability = 100;
    patch.forecastCategory = 'CLOSED';
    return { patch, transition: existing.status !== 'WON' ? 'won' : null };
  }

  if (stage.isLost) {
    patch.status = 'LOST';
    patch.actualCloseDate = new Date();
    patch.probability = 0;
    patch.forecastCategory = 'OMITTED';
    const reason = lossReason?.trim() || (existing.status === 'LOST' ? existing.lostReason : null);
    if (!reason || reason === 'Moved to lost stage') {
      throw new BusinessRuleError('Provide a loss reason before moving a deal to Lost.');
    }
    patch.lostReason = reason;
    patch.closeReason = reason;
    return { patch, transition: existing.status !== 'LOST' ? 'lost' : null };
  }

  patch.probability = effectiveProbability({ stage });
  if (existing.status === 'WON' || existing.status === 'LOST') {
    // Moved back OUT of a terminal stage: reopen and clear close side-effects.
    patch.status = 'OPEN';
    patch.actualCloseDate = null;
    patch.forecastCategory = deriveForecastCategory(stage.probability);
    patch.lostReason = null;
    patch.lostDetail = null;
    patch.closeReason = null;
    return { patch, transition: 'reopen' };
  }

  // Ordinary open→open move: forecast category follows the destination stage.
  patch.forecastCategory = deriveForecastCategory(stage.probability);
  return { patch, transition: null };
}

// ─── Types ──────────────────────────────────────────────────────────────────

/** Full deal read-shape for detail views (Section 34.2 `GET /deals/:id`). */
export type DealWithRelations = Prisma.DealGetPayload<{
  include: {
    account: true;
    pipeline: true;
    stage: true;
    contacts: { include: { contact: true } };
  };
}>;

/** Row shape returned by `listDealContacts` — join + Contact. */
export type DealContactWithContact = Prisma.DealContactGetPayload<{
  include: { contact: true };
}>;

/** Filters for `listDeals` (derived from `DealListQuerySchema`). */
export interface DealListFilters {
  forecastWindow?: { start: Date; end: Date };
  pipelineId?: string;
  stageId?: string;
  ownerId?: string;
  accountId?: string;
  status?: 'OPEN' | 'WON' | 'LOST' | 'DORMANT';
  search?: string;
  minAmount?: number;
  maxAmount?: number;
  /** When true, narrows to renewal deals; when false, excludes them. */
  isRenewal?: boolean;
  /** ISO date — narrows to deals whose contract ends before this cutoff. */
  contractEndBefore?: string;
  /** When true, soft-deleted (DORMANT) deals are included. Default false. */
  includeDeleted?: boolean;
}

/** Pagination + sort for `listDeals`. */
export interface DealListPagination {
  page: number;
  limit: number;
  sortBy?: 'createdAt' | 'updatedAt' | 'amount' | 'expectedCloseDate';
  sortDir: 'asc' | 'desc';
}

/**
 * Per-request access context for read paths. Carries the ownership-scope `where`
 * fragment (from `applyOwnershipScope`) that must be intersected into every list
 * query, and the caller's roles for FieldPermission read-masking. Both are
 * optional so existing callers/tests behave exactly as before when omitted.
 */
export interface ReadAccessContext {
  /** Ownership-scope Prisma `where` fragment (`{}` = all, `{ ownerId: ... }`, etc.). */
  ownershipWhere?: Record<string, unknown>;
  reader?: import('@nexus/shared-types').JwtPayload;
  subordinates?: ReadonlySet<string>;
  /** Caller roles from the JWT, used for field-level read masking. */
  roles?: string[];
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function buildDealListWhere(
  tenantId: string,
  filters: DealListFilters
): Prisma.DealWhereInput {
  const where: Prisma.DealWhereInput = { tenantId, ...(filters.forecastWindow ? { isWorkspaceSample: false } : {}) };

  if (filters.status) {
    where.status = filters.status;
  } else if (!filters.includeDeleted) {
    where.status = { not: 'DORMANT' };
  }

  if (filters.includeDeleted) {
    where.deletedAt = {};
  }

  if (filters.forecastWindow) {
    Object.assign(where, forecastOpenWhere());
    where.expectedCloseDate = { gte: filters.forecastWindow.start, lte: filters.forecastWindow.end };
  }
  if (filters.pipelineId) where.pipelineId = filters.pipelineId;
  if (filters.stageId) where.stageId = filters.stageId;
  if (filters.ownerId) where.ownerId = filters.ownerId;
  if (filters.accountId) where.accountId = filters.accountId;
  if (filters.isRenewal !== undefined) where.isRenewal = filters.isRenewal;
  if (filters.contractEndBefore) {
    where.contractEndDate = { lte: new Date(filters.contractEndBefore) };
  }

  if (filters.search?.trim()) {
    where.name = { contains: filters.search.trim(), mode: 'insensitive' };
  }

  if (filters.minAmount !== undefined || filters.maxAmount !== undefined) {
    const amount: Prisma.DecimalFilter = {};
    if (filters.minAmount !== undefined) amount.gte = new Prisma.Decimal(filters.minAmount);
    if (filters.maxAmount !== undefined) amount.lte = new Prisma.Decimal(filters.maxAmount);
    where.amount = amount;
  }

  return where;
}

function resolveSortField(
  sortBy: DealListPagination['sortBy']
): keyof Prisma.DealOrderByWithRelationInput {
  switch (sortBy) {
    case 'amount':
    case 'expectedCloseDate':
    case 'updatedAt':
      return sortBy;
    case 'createdAt':
    default:
      return 'createdAt';
  }
}

function decimalToNumber(value: Prisma.Decimal): number {
  return Number(value.toString());
}

/**
 * Derives the missing side of the mrr/arr pair (arr = mrr * 12) when a write
 * supplies exactly one of them. Fail-open: if both or neither are provided, the
 * provided values pass through unchanged (never fabricated). Returns only the
 * keys that should be written so callers can spread it into a Prisma patch.
 */
function deriveRecurringRevenue(
  mrrIn: number | null | undefined,
  arrIn: number | null | undefined
): { mrr?: Prisma.Decimal | null; arr?: Prisma.Decimal | null } {
  const hasMrr = mrrIn !== undefined && mrrIn !== null;
  const hasArr = arrIn !== undefined && arrIn !== null;
  if (hasMrr && !hasArr) {
    return {
      mrr: new Prisma.Decimal(mrrIn as number),
      arr: new Prisma.Decimal((mrrIn as number) * 12),
    };
  }
  if (hasArr && !hasMrr) {
    return {
      arr: new Prisma.Decimal(arrIn as number),
      mrr: new Prisma.Decimal((arrIn as number) / 12),
    };
  }
  const out: { mrr?: Prisma.Decimal | null; arr?: Prisma.Decimal | null } = {};
  if (mrrIn !== undefined) out.mrr = mrrIn === null ? null : new Prisma.Decimal(mrrIn);
  if (arrIn !== undefined) out.arr = arrIn === null ? null : new Prisma.Decimal(arrIn);
  return out;
}

// Forward only business evidence, never bundled relations or actor metadata.
// The edit path supplies the field-permission-filtered candidate. Drag, win
// and loss supply the persisted record, using the same rule vocabulary.
function blueprintEvidence(deal: Record<string, unknown>) {
  return {
    accountId: deal.accountId,
    ownerId: deal.ownerId,
    currency: deal.currency,
    source: deal.source,
    customFields: deal.customFields,
    competitors: deal.competitors,
    meddicicScore: deal.meddicicScore,
    meddicicData: deal.meddicicData,
  };
}

function dealSnapshotForHistory(d: Deal): Record<string, unknown> {
  return {
    name: d.name,
    amount: d.amount.toString(),
    currency: d.currency,
    forecastCategory: d.forecastCategory,
    stageId: d.stageId,
    pipelineId: d.pipelineId,
    probability: d.probability,
    expectedCloseDate: d.expectedCloseDate?.toISOString() ?? null,
    ownerId: d.ownerId,
    accountId: d.accountId,
    closeReason: d.closeReason ?? null,
    lostReason: d.lostReason ?? null,
    status: d.status,
  };
}

function computeMeddicicScore(data: MeddicicDataInput): number {
  const individual =
    data.metrics.score +
    data.decisionCriteria.score +
    data.decisionProcess.score +
    data.paperProcess.score +
    data.identifyPain.score;
  const boolScores =
    (data.economicBuyer.identified ? 100 : 0) +
    (data.champion.identified ? 100 : 0) +
    (data.competition.identified ? 100 : 0);
  return Math.round((individual + boolScores) / 8);
}

// ─── Service Factory ────────────────────────────────────────────────────────

/**
 * Deals service (Section 34.2) — all business logic for `/api/v1/deals`.
 *
 * Publishes Kafka events via {@link NexusProducer}:
 * - `deal.created` on `createDeal`
 * - `deal.stage_changed` on `moveDealToStage`
 * - `deal.won` on `markDealWon`
 * - `deal.lost` on `markDealLost`
 */
export function createDealsService(prisma: CrmPrisma, producer: NexusProducer) {
  async function primaryContactId(tenantId: string, dealId: string) {
    const primary = await prisma.dealContact?.findFirst?.({
      where: { tenantId, dealId, isPrimary: true }, select: { contactId: true },
    }).catch(() => undefined);
    return primary?.contactId;
  }
  async function openStage(tenantId: string, pipelineId: string, preferred?: string) {
    const where = { tenantId, pipelineId, isLost: false, isWon: false, deletedAt: null };
    if (preferred) {
      const current = await prisma.stage.findFirst({ where: { ...where, id: preferred } });
      if (current) return current;
    }
    return prisma.stage.findFirst({ where, orderBy: { order: 'asc' } });
  }

  /** Loads a deal scoped to the tenant or throws `NotFoundError`. */
  async function loadDealOrThrow(tenantId: string, id: string) {
    const row = await prisma.deal.findFirst({ where: { id, tenantId }, include:{pipeline:{select:{type:true,name:true}}} });
    if (!row) {
      throw new NotFoundError('Deal', id);
    }
    return row;
  }

  /**
   * Counts how many times a deal's `expectedCloseDate` was pushed *later* using
   * the field-change log (populated on deal writes). A push is a change where
   * both old and new values parse as dates and the new date is later than the
   * old. Fail-open: any read/parse error yields 0 so scoring never breaks.
   */
  async function countCloseDatePushes(tenantId: string, dealId: string): Promise<number> {
    try {
      const changes = await prisma.fieldChangeLog.findMany({
        where: { tenantId, objectType: 'deal', objectId: dealId, fieldName: 'expectedCloseDate' },
        orderBy: { changedAt: 'asc' },
        select: { oldValue: true, newValue: true },
      });
      let pushes = 0;
      for (const change of changes) {
        if (!change.oldValue || !change.newValue) continue;
        const oldTime = new Date(change.oldValue).getTime();
        const newTime = new Date(change.newValue).getTime();
        if (Number.isFinite(oldTime) && Number.isFinite(newTime) && newTime > oldTime) {
          pushes += 1;
        }
      }
      return pushes;
    } catch {
      return 0;
    }
  }

  // A manual win must use the same net as an automatic close. Never infer
  // pre-tax value from a legacy gross-only quote or mix currencies.
  async function acceptedValue(existing:Deal) {
    if (!prisma.quoteProjection) return undefined;
    const offer = await prisma.quoteProjection.findFirst({
      where: {tenantId:existing.tenantId,dealId:existing.id,accountId:existing.accountId,
        status:{in:['ACCEPTED','SIGNED','CONVERTED','CONVERTED_TO_ORDER']}},
      orderBy:[{projectedAt:'desc'},{id:'desc'}],
      select:{acceptedNet:true,currency:true},
    });
    if (!offer) return undefined;
    if (offer.acceptedNet == null || offer.currency !== existing.currency)
      throw new BusinessRuleError('Review the accepted quote currency and net value before closing.');
    return {total:Number(offer.acceptedNet),currency:offer.currency};
  }

  /** Loads a deal with all detail relations or throws `NotFoundError`. */
  async function loadDealWithRelations(
    tenantId: string,
    id: string
  ): Promise<DealWithRelations> {
    const row = await prisma.deal.findFirst({
      where: { id, tenantId },
      include: {
        account: true,
        pipeline: true,
        stage: true,
        contacts: { include: { contact: true } },
      },
    });
    if (!row) {
      throw new NotFoundError('Deal', id);
    }
    return row;
  }

  return {
    /**
     * Lists deals for a tenant with optional filters and pagination.
     * Soft-deleted (`DORMANT`) deals are excluded unless `filters.includeDeleted`
     * is true or the caller explicitly filters by `status=DORMANT`.
     */
    async listDeals(
      tenantId: string,
      filters: DealListFilters,
      pagination: DealListPagination,
      access?: ReadAccessContext
    ): Promise<PaginatedResult<Deal>> {
      // Intersect the ownership-scope fragment with the filter-derived where.
      // `own`/`team` add an `ownerId` constraint; `all` (or omitted) adds nothing.
      // This is ADDITIVE to the tenantId isolation already baked into where.
      const where = buildDealListWhere(tenantId, filters);
      if (access?.ownershipWhere) {
        // An explicit owner filter must narrow a team grant, never replace it.
        if (filters.ownerId) where.AND = [access.ownershipWhere];
        else Object.assign(where, access.ownershipWhere);
      }
      const { page, limit, sortDir } = pagination;
      const sortField = resolveSortField(pagination.sortBy);
      const orderBy: Prisma.DealOrderByWithRelationInput = { [sortField]: sortDir };
      let visibleTotal: number | undefined;
      // Count only visible deals. Keep just the current page of IDs so even
      // very large teams stay below the SQL bind-parameter limit.
      if (access?.reader && !access.reader.roles?.some(role => role === 'SUPER_ADMIN' || role === 'ADMIN')) {
        const ids: string[] = [];
        let cursor: string | undefined;
        visibleTotal = 0;
        const offset = (page - 1) * limit;
        for (;;) {
          const batch: { id: string; ownerId: string; territoryId: string | null }[] = await prisma.deal.findMany({
            where, orderBy: [orderBy, { id: sortDir }], ...(cursor && { cursor: { id: cursor }, skip: 1 }), take: 2000,
            select: { id: true, ownerId: true, territoryId: true },
          });
          const visible = await filterReadableRecords(prisma, tenantId, access.reader, 'deal', batch, access.subordinates);
          for (const row of visible) {
            if (visibleTotal >= offset && ids.length < limit) ids.push(row.id);
            visibleTotal++;
          }
          if (batch.length < 2000) break;
          cursor = batch[batch.length - 1]!.id;
        }
        where.id = { in: ids };
      }
      // RR-H13: cache-aside. Key folds tenant + filters + pagination + ownership
      // scope + roles so RBAC-scoped / field-masked results never leak.
      const result = await cachedListRead(
        'deal',
        tenantId,
        { filters, pagination, visibleTotal, allowed: where.id, ownership: access?.ownershipWhere ?? null, roles: access?.roles ?? null },
        async () => {
          const [total, rows] = await Promise.all([
            visibleTotal ?? prisma.deal.count({ where }),
            prisma.deal.findMany({
              where,
              skip: visibleTotal === undefined ? (page - 1) * limit : 0,
              take: limit,
              orderBy: [orderBy, { id: sortDir }],
              ...(filters.forecastWindow && { include: { stage: { select: { probability: true } } } }),
            }),
          ]);

          // Historical rows can retain a stale probability until their next edit.
          // Resolve it before masking and never expose the joined stage to the list.
          const listRows = filters.forecastWindow
            ? rows.map(({ stage, ...row }: Deal & { stage?: { probability: number } }) => ({
                ...row, probability: effectiveProbability({ stage, probability: row.probability }),
              }))
            : rows;
          const masked = (await maskFieldPermissions(
            prisma,
            tenantId,
            'deal',
            listRows as unknown as Record<string, unknown>[],
            access?.roles
          )) as unknown as Deal[];

          return toPaginatedResult(masked, total, page, limit);
        }
      );
      // An administrator can revoke access without changing the role or refreshing the cached page.
      return { ...result, data: await maskFieldPermissions(prisma, tenantId, 'deal',
        result.data as unknown as Record<string, unknown>[], access?.roles) as unknown as Deal[] };
    },

    /**
     * Returns a deal with `account`, `pipeline`, `stage`, and `contacts.contact`.
     * Throws `NotFoundError` if the deal is not in the tenant.
     */
    async getDealById(
      tenantId: string,
      id: string,
      access?: ReadAccessContext
    ): Promise<DealWithRelations> {
      const row = await loadDealWithRelations(tenantId, id);
      return (await maskFieldPermissions(
        prisma,
        tenantId,
        'deal',
        row as unknown as Record<string, unknown>,
        access?.roles
      )) as unknown as DealWithRelations;
    },

    /**
     * Creates a deal for a tenant, validates that `accountId`, `pipelineId`,
     * and `stageId` all belong to the same tenant and that the stage is a
     * member of the given pipeline. Links optional `contactIds` via
     * `DealContact`. `deal.created` is published by the outbox write for the
     * insert, not from here.
     */
    async createDeal(tenantId: string, data: CreateDealInput, actor?: { userId: string; userEmail?: string }): Promise<Deal> {
      const [account, pipeline, stage] = await Promise.all([
        prisma.account.findFirst({ where: { id: data.accountId, tenantId } }),
        prisma.pipeline.findFirst({ where: { id: data.pipelineId, tenantId } }),
        prisma.stage.findFirst({ where: { id: data.stageId, tenantId } }),
      ]);
      if (!account) throw new NotFoundError('Account', data.accountId);
      if (!pipeline) throw new NotFoundError('Pipeline', data.pipelineId);
      if (!stage) throw new NotFoundError('Stage', data.stageId);
      if (stage.pipelineId !== pipeline.id) {
        throw new BusinessRuleError('Stage does not belong to the given pipeline');
      }

      requireStageEvidence(stage.requiredFields, data);
      await validateCustomFields(prisma,tenantId,'deal',data.customFields);
      const uniqueContactIds = [...new Set(data.contactIds ?? [])];
      if (uniqueContactIds.length > 0) {
        const contactRows = await prisma.contact.findMany({
          where: { id: { in: uniqueContactIds }, tenantId },
          select: { id: true },
        });
        if (contactRows.length !== uniqueContactIds.length) {
          throw new NotFoundError('Contact', 'invalid');
        }
      }

      if (stage.isWon || stage.isLost) {
        throw new BusinessRuleError('Create a deal in an open stage before closing it.');
      }
      const probability = effectiveProbability({ stage, probability: data.probability });

      if (data.forecastCategory === 'CLOSED') {
        throw new BusinessRuleError('Only a won deal can have the CLOSED forecast category.');
      }
      const forecastCategory = data.forecastCategory ?? deriveForecastCategory(probability);

      // arr = mrr * 12 (and vice-versa) when only one side is supplied. Schema
      // may not expose these on create today; guarded so it works if it does.
      const createRecurring = deriveRecurringRevenue(
        (data as { mrr?: number | null }).mrr,
        (data as { arr?: number | null }).arr
      );

      // Enforce active validation rules (fail-open: no rules / eval error => allow).
      await enforceValidationRules(prisma, tenantId, 'deal', {
        ...data, amount: data.amount ?? 0, currency: data.currency ?? 'USD',
        status: 'OPEN', probability, forecastCategory,
      });

      const created = await prisma.deal.create({
        data: {
          tenantId,
          ownerId: data.ownerId,
          accountId: data.accountId,
          pipelineId: data.pipelineId,
          stageId: data.stageId,
          name: data.name,
          amount: new Prisma.Decimal(data.amount ?? 0),
          currency: data.currency ?? 'USD',
          probability,
          forecastCategory,
          ...(createRecurring.mrr !== undefined ? { mrr: createRecurring.mrr } : {}),
          ...(createRecurring.arr !== undefined ? { arr: createRecurring.arr } : {}),
          expectedCloseDate: data.expectedCloseDate
            ? new Date(data.expectedCloseDate)
            : null,
          source: data.source ?? null,
          campaignId: data.campaignId ?? null,
          customFields: (data.customFields ?? {}) as Prisma.InputJsonValue,
          tags: data.tags ?? [],
          ...(uniqueContactIds.length > 0
            ? {
                contacts: {
                  create: uniqueContactIds.map((contactId, idx) => ({
                    tenantId,
                    contactId,
                    isPrimary: idx === 0,
                  })),
                },
              }
            : {}),
        },
      });

      // `deal.created` is published by the Prisma extension's outbox write for
      // this same insert, so it is not published here. Two publishers meant every
      // consumer saw one creation twice with different payloads and different
      // event ids: a duplicate analytics row with an empty deal id, a duplicate
      // workflow execution, and a `payload.dealId` that only one of the two
      // carried. Consumers read the canonical row now (`dealId ?? id`, and
      // `Number(amount)` which handles the Decimal-as-string form).

      // ─── External territory-service routing (additive, enrichment-only) ─────
      // STRICTLY FAIL-OPEN: runs AFTER the row is committed (no open
      // transaction) and the client swallows every error (returning null +
      // warn), so a territory-service outage/timeout/non-2xx can NEVER fail or
      // roll back the deal create. Skipped entirely when TERRITORY_SERVICE_URL is
      // unset. territoryId is a plain string column (no FK), so persisting an
      // external territory id always succeeds. Owner is only overridden when the
      // caller did not explicitly choose one.
      if (isTerritoryRoutingEnabled()) {
        const routing = await assignTerritory(tenantId, 'deal', {
          amount: created.amount != null ? Number(created.amount) : undefined,
          currency: created.currency,
          country: account.country ?? account.billingCountry ?? undefined,
          city: account.city ?? account.billingCity ?? undefined,
          region: account.billingState ?? undefined,
          postalCode: account.zipCode ?? account.billingPostalCode ?? undefined,
          industry: account.industry ?? undefined,
          source: created.source ?? undefined,
        });
        if (routing?.territoryId) {
          const ownerExplicitlySet = Boolean(data.ownerId);
          const prevOwnerId = created.ownerId;
          const nextOwnerId =
            !ownerExplicitlySet && routing.ownerId ? routing.ownerId : prevOwnerId;
          try {
            await prisma.deal.update({
              where: { id: created.id },
              data: { territoryId: routing.territoryId, ownerId: nextOwnerId },
            });
            created.territoryId = routing.territoryId;
            created.ownerId = nextOwnerId;
            if (nextOwnerId !== prevOwnerId) {
              await producer
                .publish(TOPICS.DEALS, {
                  type: 'deal.assigned',
                  tenantId,
                  payload: {
                    dealId: created.id,
                    tenantId,
                    newOwnerId: nextOwnerId,
                    previousOwnerId: prevOwnerId,
                    dealName: created.name,
                  },
                })
                .catch(() => undefined);
            }
          } catch (err) {
            console.warn(
              '[territory-client] deal territory persist failed; continuing',
              err
            );
          }
        }
      }

      updateDealDataQuality(prisma, created.id).catch(() => undefined);

      // Full field-history: initial snapshot on CREATE (oldValue=null per tracked
      // field). Fail-open inside the helper so history never breaks the create.
      await recordCreateSnapshot(
        prisma,
        tenantId,
        'deal',
        created.id,
        created as unknown as Record<string, unknown>,
        actor?.userId ?? created.ownerId,
        actor ? actor.userEmail : 'system'
      );

      return created;
    },

    /**
     * Creates a NEW deal that is the renewal of an existing (source) deal.
     * Copies account/owner/amount/currency (plus products + team) from the
     * source, flags the new deal `isRenewal=true` with `renewedFromDealId`
     * pointing at the source, and opens it at the first stage of a `renewal`-type
     * pipeline if one exists (else an open stage in the source pipeline).
     * `deal.created` for the new row is published by the outbox write, as it is
     * for every other Deal insert.
     */
    async convertDealToRenewal(
      tenantId: string,
      sourceId: string,
      input: { contractEndDate?: string | null; renewalProbability?: number | null }
    ): Promise<Deal> {
      const source = await loadDealOrThrow(tenantId, sourceId);

      // Prefer the first stage of a renewal-type pipeline; fall back to source's.
      const renewalPipeline = await prisma.pipeline.findFirst({
        where: { tenantId, type: 'renewal', isActive: true, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      const target = (renewalPipeline && await openStage(tenantId, renewalPipeline.id))
        || await openStage(tenantId, source.pipelineId, source.stageId);
      if (!target) throw new BusinessRuleError('Configure an open stage before creating a renewal.');
      const probability = effectiveProbability({ stage: target });

      const created = await prisma.$transaction(async (tx) => {
        const [products, team] = await Promise.all([
          tx.dealProduct.findMany({ where: { tenantId, dealId: sourceId } }),
          tx.dealTeam.findMany({ where: { tenantId, dealId: sourceId } }),
        ]);
        return tx.deal.create({
          data: {
            tenantId,
            ownerId: source.ownerId,
            accountId: source.accountId,
            pipelineId: target.pipelineId,
            stageId: target.id,
            probability,
            forecastCategory: deriveForecastCategory(probability),
            name: `${source.name} (Renewal)`,
            amount: source.amount,
            currency: source.currency,
            status: 'OPEN',
            isRenewal: true,
            renewedFromDealId: source.id,
            contractEndDate: input.contractEndDate
              ? new Date(input.contractEndDate)
              : source.contractEndDate,
            renewalProbability: input.renewalProbability ?? source.renewalProbability,
            mrr: source.mrr,
            arr: source.arr,
            ...(products.length > 0
              ? {
                  products: {
                    create: products.map((p) => ({
                      tenantId,
                      productId: p.productId,
                      name: p.name,
                      quantity: p.quantity,
                      unitPrice: p.unitPrice,
                      discountPercent: p.discountPercent,
                      lineTotal: p.lineTotal,
                      currency: p.currency,
                    })),
                  },
                }
              : {}),
            ...(team.length > 0
              ? {
                  team: {
                    create: team.map((t) => ({
                      tenantId,
                      userId: t.userId,
                      role: t.role,
                      splitPercent: t.splitPercent,
                      splitType: t.splitType,
                    })),
                  },
                }
              : {}),
          },
        });
      });

      // The outbox write for this insert publishes `deal.created`; see the note
      // in createDeal for why there is only one publisher.

      updateDealDataQuality(prisma, created.id).catch(() => undefined);

      return created;
    },

    /**
     * Partially updates a deal. Any of `accountId`, `pipelineId`, `stageId`
     * included in `data` are re-validated against the tenant; if both
     * `pipelineId` and `stageId` change, they are checked for consistency.
     * Stage changes do NOT publish `deal.stage_changed` here — callers should
     * use `moveDealToStage` for that transition.
     */
    async updateDeal(
      tenantId: string,
      id: string,
      data: UpdateDealInput,
      actor?: { userId: string; userEmail?: string },
      roles?: string[],
      ifMatch?: string
    ): Promise<Deal> {
      const existing = await loadDealOrThrow(tenantId, id);
      const revision = recordRevision(existing.updatedAt, ifMatch);

      if (data.accountId && data.accountId !== existing.accountId) {
        const account = await prisma.account.findFirst({
          where: { id: data.accountId, tenantId },
        });
        if (!account) throw new NotFoundError('Account', data.accountId);
      }

      const targetPipelineId = data.pipelineId ?? existing.pipelineId;
      const targetStageId = data.stageId ?? existing.stageId;
      if (regulated(existing.pipeline) && existing.status === 'WON' && (
        (data.amount !== undefined && Number(data.amount) !== Number(existing.amount)) ||
        (data.currency !== undefined && data.currency !== existing.currency) ||
        (data.accountId !== undefined && data.accountId !== existing.accountId) ||
        (data.ownerId !== undefined && data.ownerId !== existing.ownerId)
      )) {
        throw new BusinessRuleError('Reopen this regulated deal before changing its approved terms.');
      }
      if (regulated(existing.pipeline) && targetPipelineId !== existing.pipelineId) {
        throw new BusinessRuleError('Regulated deals must remain in their original pipeline.');
      }

      if (data.pipelineId || data.stageId) {
        const [pipeline, stage] = await Promise.all([
          prisma.pipeline.findFirst({ where: { id: targetPipelineId, tenantId } }),
          prisma.stage.findFirst({ where: { id: targetStageId, tenantId } }),
        ]);
        if (!pipeline) throw new NotFoundError('Pipeline', targetPipelineId);
        if (regulated(pipeline) && targetPipelineId !== existing.pipelineId && (stage?.isWon || existing.status === 'WON')) {
          throw new BusinessRuleError('Enter the regulated pipeline at an open stage before requesting approval.');
        }
        if (!stage) throw new NotFoundError('Stage', targetStageId);
        if (stage.pipelineId !== pipeline.id) {
          throw new BusinessRuleError('Stage does not belong to the given pipeline');
        }
      }

      // Stage→outcome reconciliation for the generic update path. `updateDeal`
      // can change `stageId` just like `moveDealToStage`, so it must close/reopen
      // the deal the same way — otherwise a PATCH parks a deal in Closed Won
      // while `status` stays OPEN and no `deal.won` is ever published.
      let stageOutcome: {
        patch: Record<string, unknown>;
        transition: 'won' | 'lost' | 'reopen' | null;
      } | null = null;

      // Terminal-state guard (BL-13): a generic update must not silently change
      // the lifecycle status of a closed deal, nor jump a deal to a terminal state
      // (that must go through winDeal/loseDeal, which stamp the close date + emit
      // the won/lost events, and reopenDeal to move a closed deal back to OPEN).
      if (data.status !== undefined && data.status !== existing.status) {
        const TERMINAL = ['WON', 'LOST'];
        if (TERMINAL.includes(existing.status)) {
          throw new BusinessRuleError(
            `Deal is ${existing.status} — reopen it before changing status`
          );
        }
        if (TERMINAL.includes(data.status)) {
          throw new BusinessRuleError(
            `Use the win/lose action to move a deal to ${data.status}`
          );
        }
      }

      const updateData: Prisma.DealUpdateInput = {
        version: { increment: 1 },
      };
      if (data.name !== undefined) updateData.name = data.name;
      if (data.amount !== undefined) updateData.amount = new Prisma.Decimal(data.amount);
      if (data.currency !== undefined) updateData.currency = data.currency;
      if (data.probability !== undefined && (!data.stageId || data.stageId === existing.stageId)) {
        const stage = await prisma.stage.findFirst({ where: { tenantId, id: targetStageId } });
        if (!stage) throw new NotFoundError('Stage', targetStageId);
        updateData.probability = existing.status === 'WON' ? 100 : existing.status === 'LOST' ? 0
          : effectiveProbability({ stage, probability: data.probability });
      }
      if (data.expectedCloseDate !== undefined) {
        updateData.expectedCloseDate = data.expectedCloseDate
          ? new Date(data.expectedCloseDate)
          : null;
      }
      if (data.source !== undefined) updateData.source = data.source;
      if (data.campaignId !== undefined) updateData.campaignId = data.campaignId;
      if (data.customFields !== undefined) {
        updateData.customFields = data.customFields as Prisma.InputJsonValue;
      }
      if (data.tags !== undefined) updateData.tags = data.tags;
      // ─── Renewal / recurring-revenue fields (additive; schema already exposes) ─
      if (data.contractEndDate !== undefined) {
        updateData.contractEndDate = data.contractEndDate
          ? new Date(data.contractEndDate)
          : null;
      }
      if (data.renewalProbability !== undefined) {
        updateData.renewalProbability = data.renewalProbability;
      }
      if (data.isRenewal !== undefined) updateData.isRenewal = data.isRenewal;
      if (data.renewedFromDealId !== undefined) {
        updateData.renewedFromDealId = data.renewedFromDealId;
      }
      // arr = mrr * 12 (and vice-versa) when only one side is supplied. Fail-open.
      if (data.mrr !== undefined || data.arr !== undefined) {
        const recurring = deriveRecurringRevenue(data.mrr, data.arr);
        if (recurring.mrr !== undefined) updateData.mrr = recurring.mrr;
        if (recurring.arr !== undefined) updateData.arr = recurring.arr;
      }
      if (data.status !== undefined) updateData.status = data.status;
      if (data.lostReason !== undefined) updateData.lostReason = data.lostReason;
      if (data.closeReason !== undefined) updateData.closeReason = data.closeReason;
      if (data.forecastCategory !== undefined) {
        updateData.forecastCategory = data.forecastCategory;
      }
      if (data.meddicicData !== undefined) {
        updateData.meddicicData = data.meddicicData as Prisma.InputJsonValue;
      }
      if (data.ownerId !== undefined) updateData.ownerId = data.ownerId;
      if (data.accountId !== undefined) {
        updateData.account = { connect: { id: data.accountId } };
      }
      if (data.pipelineId !== undefined) {
        updateData.pipeline = { connect: { id: data.pipelineId } };
      }
      if (data.stageId !== undefined) {
        updateData.stage = { connect: { id: data.stageId } };
      }

      // FieldPermission: strip scalar fields the caller may not write (fail-open).
      // Relation-connect keys (account/pipeline/stage) and `version` never match
      // a FieldPermission row, so they are left untouched.
      const permResult = await applyFieldPermissions(
        prisma,
        tenantId,
        'deal',
        updateData as Record<string, unknown>,
        roles
      );
      const safeUpdateData = permResult.update as Prisma.DealUpdateInput;
      await validateCustomFields(prisma,tenantId,'deal',safeUpdateData.customFields===undefined?existing.customFields:safeUpdateData.customFields);

      // Validation rules run against the post-write record. Build the candidate
      // from the raw scalar patch merged onto the existing row, dropping any
      // fields the FieldPermission guard stripped.
      const patchForValidation: Record<string, unknown> = { ...(data as Record<string, unknown>) };
      for (const stripped of permResult.stripped) delete patchForValidation[stripped];
      const candidate = mergeForValidation(existing as Record<string, unknown>, patchForValidation);

      // Only evidence that survives field permissions can satisfy a transition.
      if (data.stageId && data.stageId !== existing.stageId) {
        const [contacts, activities, targetStage] = await Promise.all([
          prisma.dealContact.findMany({ where: { dealId: id }, include: { contact: true } }),
          prisma.activity.findMany({ where: { dealId: id, tenantId } }),
          prisma.stage.findFirst({
            where: { id: data.stageId, tenantId },
            select: { isWon: true, isLost: true, probability: true, requiredFields: true },
          }),
        ]);
        const safeContacts = contacts ?? [];
        const safeActivities = activities ?? [];
        requireStageEvidence(targetStage?.requiredFields, {
          ...candidate, contactIds: safeContacts.map(c => c.contactId),
        });
        await assertValidStageTransition(tenantId, targetPipelineId, existing.stageId, data.stageId, {
          ...blueprintEvidence(candidate),
          amount: Number(candidate.amount),
          name: candidate.name,
          expectedCloseDate: candidate.expectedCloseDate instanceof Date
            ? candidate.expectedCloseDate.toISOString() : candidate.expectedCloseDate ?? undefined,
          probability: existing.probability,
          contactId: safeContacts.find(c => c.isPrimary)?.contactId,
          linkedContacts: safeContacts.map(c => ({ id: c.contactId })),
          completedActivityTypes: safeActivities.filter(a => a.status === 'COMPLETED').map(a => a.type),
          activities: safeActivities.map(a => ({ type: a.type, completed: a.status === 'COMPLETED' })),
        }, { toStageIsTerminal: Boolean(targetStage?.isWon || targetStage?.isLost) });

        if (!targetStage) throw new NotFoundError('Stage', data.stageId);
        if (targetStage.isWon && regulated(existing.pipeline)) {
          if (Number(candidate.amount) !== Number(existing.amount) || candidate.currency !== existing.currency ||
              candidate.ownerId !== existing.ownerId || candidate.accountId !== existing.accountId || candidate.name !== existing.name) {
            throw new BusinessRuleError('Save material changes and obtain a new review before closing this deal.');
          }
          await requireRegulatedReview(prisma, existing);
        }
        stageOutcome = deriveStageOutcomeReconciliation(targetStage, {
          status: existing.status,
          lostReason: existing.lostReason,
        }, data.lostReason ?? data.closeReason);
      }

      // Apply the stage→outcome reconciliation AFTER the FieldPermission pass.
      // These fields are a SYSTEM invariant derived from the destination stage,
      // not a caller-supplied write, so they must not be stripped: a rep who
      // lacks write access to `status` may still legitimately drag a deal into
      // Closed Won, and the deal must actually close.
      if (stageOutcome) {
        // Terminal transitions must set their own category. An explicit, authorized
        // category wins over a non-terminal stage's probability-based default.
        if (stageOutcome.transition === null && safeUpdateData.forecastCategory !== undefined) {
          delete stageOutcome.patch.forecastCategory;
        }
        if (stageOutcome.transition === 'won') {
          const quote = await acceptedValue(existing);
          if (quote) {
            if ((regulated(existing.pipeline) && quote.total !== Number(existing.amount)) ||
                candidate.currency !== existing.currency || candidate.accountId !== existing.accountId)
              throw new BusinessRuleError('The accepted offer must match the approved deal before closing.');
            safeUpdateData.amount = new Prisma.Decimal(quote.total);
            candidate.amount = safeUpdateData.amount;
          }
        }
        Object.assign(safeUpdateData, stageOutcome.patch);
        Object.assign(candidate, stageOutcome.patch);
      }

      if (safeUpdateData.forecastCategory === 'CLOSED' && (safeUpdateData.status ?? existing.status) !== 'WON') {
        throw new BusinessRuleError('Only a won deal can have the CLOSED forecast category.');
      }

      await enforceValidationRules(
        prisma,
        tenantId,
        'deal',
        candidate
      );

      // Compare and update in one statement. Losing a race must not increment
      // the version or publish a duplicate close/reopen event.
      const expectedVersion = (data as { version?: number }).version ?? (stageOutcome ? existing.version : undefined);
      let updated: Awaited<ReturnType<typeof prisma.deal.update>>;
      try {
        // A repeated direct assignment must preserve the approved revision just
        // like bulk reassignment. Recheck the row after validation so a stale
        // request cannot claim success after a concurrent owner or term change.
        if (data.ownerId !== undefined && data.ownerId === existing.ownerId &&
            Object.keys(data).every(key => key === 'ownerId' || key === 'version')) {
          return await prisma.deal.findFirstOrThrow({
            where: { id, tenantId, ownerId: existing.ownerId, updatedAt: existing.updatedAt,
              version: expectedVersion ?? existing.version },
          });
        }
        updated = await prisma.deal.update({
          where: { id, tenantId, version: expectedVersion, ...revision,
            ...(regulated(existing.pipeline) && {updatedAt:existing.updatedAt}) },
          data: safeUpdateData,
        });
      } catch (error) {
        if (ifMatch !== undefined) revisionFailure(error, ifMatch);
        if ((error as { code?: string })?.code !== 'P2025') throw error;
        const still = await prisma.deal.findFirst({ where: { id, tenantId }, select: { id: true } });
        if (!still) throw new NotFoundError('Deal', id);
        throw new NexusError('CONFLICT', 'This deal has changed. Refresh and try again.', 409);
      }

      if (actor) {
        await recordFieldChanges(
          prisma,
          tenantId,
          'deal',
          id,
          dealSnapshotForHistory(existing),
          dealSnapshotForHistory(updated),
          actor.userId,
          actor.userEmail
        );
      }

      await producer.publish(TOPICS.DEALS, {
        type: 'deal.updated',
        tenantId,
        payload: {
          id: updated.id,
          dealId: updated.id,
          dealVersion: updated.version,
          name: updated.name,
          ownerId: updated.ownerId,
          accountId: updated.accountId,
          pipelineId: updated.pipelineId,
          stageId: updated.stageId,
          status: updated.status,
          amount: decimalToNumber(updated.amount),
          currency: updated.currency,
          expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
          probability: updated.probability,
          forecastCategory: updated.forecastCategory,
          changedFields: Object.keys(updateData).filter((field) => field !== 'version'),
        },
      });

      // Ownership handoff (NOT-02): when the owner actually changed, emit a
      // dedicated `deal.assigned` so notification-service can alert the new owner.
      // Compared against the persisted row (not the raw patch) so a FieldPermission
      // strip of `ownerId` never produces a false assignment event.
      if (updated.ownerId && updated.ownerId !== existing.ownerId) {
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.assigned',
          tenantId,
          payload: {
            dealId: updated.id,
            dealVersion: updated.version,
            tenantId,
            newOwnerId: updated.ownerId,
            previousOwnerId: existing.ownerId ?? null,
            dealName: updated.name,
          },
        });
      }

      // Close-lifecycle events for a stage-driven close via the generic update
      // path. Without these, a deal patched into Closed Won never reached
      // finance/analytics/commissions as a win — the read models stayed at zero
      // while the record itself looked closed. Emitted only on an actual status
      // TRANSITION, so a repeated PATCH cannot double-count a win.
      if (stageOutcome?.transition === 'won') {
        let teamSplits: Array<{
          userId: string;
          role: string;
          splitType: string;
          splitPercent: number;
        }> = [];
        try {
          const rows = await prisma.dealTeam.findMany({ where: { tenantId, dealId: id } });
          teamSplits = rows.map((r) => ({
            userId: r.userId,
            role: r.role,
            splitType: r.splitType,
            splitPercent: Number(r.splitPercent.toFixed(2)),
          }));
        } catch {
          teamSplits = [];
        }
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.won',
          tenantId,
          payload: {
            primaryContactId: await primaryContactId(tenantId, updated.id),
            dealId: updated.id,
            dealVersion: updated.version,
            ownerId: updated.ownerId,
            accountId: updated.accountId,
            stageId: updated.stageId,
            pipelineId: updated.pipelineId,

            amountExact: updated.amount.toString(),
            amount: decimalToNumber(updated.amount),
            currency: updated.currency,
            expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
            probability: updated.probability,
            teamSplits,
          },
        });
      } else if (stageOutcome?.transition === 'reopen') {
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.reopened',
          tenantId,
          payload: {
            dealId: updated.id,
            dealVersion: updated.version,
            ownerId: updated.ownerId,
            accountId: updated.accountId,
            stageId: updated.stageId,
            pipelineId: updated.pipelineId,
            currency: updated.currency,
            expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
            probability: updated.probability,
            forecastCategory: updated.forecastCategory,

            previousStatus: existing.status,
            status: updated.status,
          },
        });
      } else if (stageOutcome?.transition === 'lost') {
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.lost',
          tenantId,
          payload: {
            dealId: updated.id,
            dealVersion: updated.version,
            ownerId: updated.ownerId,
            accountId: updated.accountId,
            stageId: updated.stageId,
            pipelineId: updated.pipelineId,
            currency: updated.currency,
            reason: updated.lostReason!,
            amount: decimalToNumber(updated.amount),
            expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
          },
        });
      }

      updateDealDataQuality(prisma, id).catch(() => undefined);

      return updated;
    },

    /** Duplicate deal fields excluding contacts / activities / notes / deal room relations. */
    async cloneDeal(
      tenantId: string,
      sourceId: string,
      cloneName?: string
    ): Promise<Deal> {
      const source = await loadDealOrThrow(tenantId, sourceId);
      const target = await openStage(tenantId, source.pipelineId, source.stageId);
      if (!target) throw new BusinessRuleError('Configure an open stage before cloning a deal.');
      const probability = effectiveProbability({ stage: target, probability: source.probability });
      return prisma.deal.create({
        data: {
          tenantId,
          ownerId: source.ownerId,
          accountId: source.accountId,
          pipelineId: source.pipelineId,
          stageId: target.id,
          name:
            cloneName?.trim() && cloneName.trim().length > 0
              ? cloneName.trim()
              : `${source.name} (Copy)`,
          amount: source.amount,
          currency: source.currency,
          probability,
          expectedCloseDate: source.expectedCloseDate,
          actualCloseDate: null,
          status: 'OPEN',
          lostReason: null,
          lostDetail: null,
          closeReason: null,
          forecastCategory: target.id === source.stageId && source.status === 'OPEN' && source.forecastCategory !== 'CLOSED'
            ? source.forecastCategory : deriveForecastCategory(probability),
          meddicicScore: source.meddicicScore,
          meddicicData: source.meddicicData as Prisma.InputJsonValue,
          competitors: source.competitors,
          source: source.source,
          campaignId: source.campaignId,
          customFields: source.customFields as Prisma.InputJsonValue,
          tags: source.tags,
          version: 1,
        },
      });
    },

    /**
     * Soft-deletes the deal by setting `deletedAt`. The row is preserved
     * so relations (activities, notes, quotes) remain intact.
     */
    async deleteDeal(
      tenantId: string,
      id: string,
      deletedBy?: string,
      deletedByName?: string
    ): Promise<void> {
      const existing = await loadDealOrThrow(tenantId, id);
      if (existing.deletedAt) {
        return;
      }
      await prisma.deal.update({
        where: { id, tenantId, version: existing.version, ...(regulated(existing.pipeline) && {updatedAt:existing.updatedAt}) },
        data: {
          deletedAt: new Date(),
          deletedBy: deletedBy ?? null,
          deletedByName: deletedByName ?? null,
          version: { increment: 1 },
        },
      });
      await producer.publish(TOPICS.DEALS, {
        type: 'deal.archived',
        tenantId,
        payload: {
          dealId: existing.id,
          dealVersion: existing.version + 1,
          ownerId: existing.ownerId,
          accountId: existing.accountId,
          status: existing.status,
        },
      });
    },

    async restoreDeal(tenantId: string, id: string, ownerId?: string): Promise<Deal> {
      const result = await prisma.$transaction(async tx => {
        const eligible = { id, tenantId, deletedAt: { not: null }, archiveHeldAt: null, ...(ownerId !== undefined && { ownerId }) };
        const row = await tx.deal.findFirst({ where: eligible, select: { accountId: true } });
        if (!row) throw new NotFoundError('Deal', id);
        await lockRestorableAccount(tx, tenantId, row.accountId);
        return tx.deal.updateMany({
          where: { ...eligible, tenantId, accountId: row.accountId },
          data: { deletedAt: null, deletedBy: null, deletedByName: null, version: { increment: 1 } },
        });
      });
      if (result.count === 0) throw new NotFoundError('Deal', id);
      const restored = await prisma.deal.findFirstOrThrow({ where: { id, tenantId } });
      await producer.publish(TOPICS.DEALS, {
        type: 'deal.restored',
        tenantId,
        payload: {
          dealId: restored.id,
          dealVersion: restored.version,
          amount: decimalToNumber(restored.amount),
          currency: restored.currency,
          pipelineId: restored.pipelineId,
          stageId: restored.stageId,
          expectedCloseDate: restored.expectedCloseDate?.toISOString() ?? null,
          probability: restored.probability,
          forecastCategory: restored.forecastCategory,
          ownerId: restored.ownerId,
          accountId: restored.accountId,
          status: restored.status,
        },
      });
      return restored;
    },

    /**
     * Moves a deal to a new stage atomically. Validates that:
     * - the deal exists in the tenant,
     * - the target stage exists in the tenant,
     * - the target stage belongs to the deal's current pipeline.
     *
     * Updates `probability` to the stage default, bumps `version`, and
     * publishes `deal.stage_changed` to `TOPICS.DEALS`.
     */
    async moveDealToStage(
      tenantId: string,
      id: string,
      stageId: string,
      loss?: { reason: string; detail?: string }
    ): Promise<Deal> {
      const existing = await loadDealOrThrow(tenantId, id);
      const stage = await prisma.stage.findFirst({
        where: { id: stageId, tenantId },
      });
      if (!stage) {
        throw new NotFoundError('Stage', stageId);
      }
      if (stage.pipelineId !== existing.pipelineId) {
        throw new BusinessRuleError(
          'Target stage does not belong to the deal pipeline'
        );
      }
      if (stage.isWon && existing.stageId !== stageId) await requireRegulatedReview(prisma, existing);
      if (existing.stageId === stageId) {
        return existing;
      }

      // Blueprint validation: enforce stage-transition rules
      const [contacts, activities] = await Promise.all([
        prisma.dealContact.findMany({ where: { dealId: id }, include: { contact: true } }),
        prisma.activity.findMany({ where: { dealId: id, tenantId } }),
      ]);
      const safeContacts = contacts ?? [];
      const safeActivities = activities ?? [];
      requireStageEvidence(stage.requiredFields, { ...existing, contactIds: safeContacts.map(c => c.contactId) });
      await assertValidStageTransition(tenantId, existing.pipelineId, existing.stageId, stageId, {
        ...blueprintEvidence(existing),
        amount: Number(existing.amount),
        name: existing.name,
        expectedCloseDate: existing.expectedCloseDate?.toISOString(),
        probability: existing.probability,
        contactId: safeContacts.find(c => c.isPrimary)?.contactId,
        linkedContacts: safeContacts.map(c => ({ id: c.contactId })),
        completedActivityTypes: safeActivities.filter(a => a.status === 'COMPLETED').map(a => a.type),
        activities: safeActivities.map(a => ({ type: a.type, completed: a.status === 'COMPLETED' })),
      }, { toStageIsTerminal: Boolean(stage.isWon || stage.isLost) });

      // BL-05: stage↔status reconciliation. The destination stage's won/lost
      // flags drive the deal status so a card dragged into a Won/Lost column is
      // actually closed (and its close side-effects/events fire), and a deal
      // dragged back out of a closed column reopens. Order/required-field gating
      // stays with the blueprint above — pipelines with no blueprint remain
      // fail-open for ordinary open→open moves; only the close/reopen status
      // transition is enforced here.
      const stageData: Prisma.DealUncheckedUpdateInput = {
        stageId,
        probability: stage.probability,
        version: { increment: 1 },
      };

      // Shared with `updateDeal` — the SAME derivation drives both stage-change
      // paths so they can never disagree about whether a deal is closed.
      const { patch, transition: statusTransition } = deriveStageOutcomeReconciliation(
        stage,
        { status: existing.status, lostReason: existing.lostReason },
        loss?.reason
      );
      if (statusTransition === 'won') {
        const quote = await acceptedValue(existing);
        if (quote) {
          if (regulated(existing.pipeline) && quote.total !== Number(existing.amount))
            throw new BusinessRuleError('The accepted offer must match the approved deal before closing.');
          Object.assign(stageData,{amount:new Prisma.Decimal(quote.total)});
        }
      }
      Object.assign(stageData, patch);
      if (loss) {
        if (!stage.isLost || stage.isWon || !loss.reason.trim()) {
          throw new BusinessRuleError('A loss reason requires a lost stage and a non-empty reason.');
        }
        stageData.lostReason = loss.reason.trim();
        stageData.closeReason = loss.reason.trim();
        stageData.lostDetail = loss.detail?.trim() || null;
      }

      await enforceValidationRules(prisma, tenantId, 'deal', { ...existing, ...stageData });
      const updated = await prisma.deal.update({
        where: { id, tenantId, version: existing.version, ...(regulated(existing.pipeline) && {updatedAt:existing.updatedAt}) },
        data: stageData,
      });

      await producer.publish(TOPICS.DEALS, {
        type: 'deal.stage_changed',
        tenantId,
        payload: {
          dealId: updated.id,
          dealVersion: updated.version,
          previousStageId: existing.stageId,
          newStageId: stage.id,
          // `stageId`/`accountId`/`pipelineId`/`currency` are the field names every
          // consumer of the deals topic reads (analytics projects them straight
          // into deal_events). Publishing only `newStageId` meant the one event
          // that REPORTS a stage change landed in the read model with a blank
          // stage_id — and a blank account_id, which also broke any report joined
          // to accounts. Keep both spellings: `newStageId` is what the
          // stage-transition consumers already pair with `previousStageId`.
          stageId: stage.id,
          accountId: updated.accountId,
          pipelineId: updated.pipelineId,
          currency: updated.currency,
          ownerId: updated.ownerId,
          amount: decimalToNumber(updated.amount),
          rottenDays: stage.rottenDays,
          stageChangedAt: new Date().toISOString(),
          expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
          probability: updated.probability,
          forecastCategory: updated.forecastCategory,
        },
      });

      // Emit the same close-lifecycle events as markDealWon/markDealLost so
      // finance/analytics/notifications react identically to a stage-driven close.
      if (statusTransition === 'won') {
        // Include deal-team splits, mirroring markDealWon's payload. Fail-open.
        let teamSplits: Array<{
          userId: string;
          role: string;
          splitType: string;
          splitPercent: number;
        }> = [];
        try {
          const rows = await prisma.dealTeam.findMany({ where: { tenantId, dealId: id } });
          teamSplits = rows.map((r) => ({
            userId: r.userId,
            role: r.role,
            splitType: r.splitType,
            splitPercent: Number(r.splitPercent.toFixed(2)),
          }));
        } catch {
          teamSplits = [];
        }
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.won',
          tenantId,
          payload: {
            primaryContactId: await primaryContactId(tenantId, updated.id),
            dealId: updated.id,
            dealVersion: updated.version,
            ownerId: updated.ownerId,
            accountId: updated.accountId,
            // Without stage/pipeline, won deals land in the read model with a
            // blank stage_id — so win-rate BY STAGE, the whole point of the
            // measure, has nothing to group on.
            stageId: updated.stageId,
            pipelineId: updated.pipelineId,

            amountExact: updated.amount.toString(),
            amount: decimalToNumber(updated.amount),
            currency: updated.currency,
            expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
            probability: updated.probability,
            teamSplits,
          },
        });
      } else if (statusTransition === 'lost') {
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.lost',
          tenantId,
          payload: {
            dealId: updated.id,
            dealVersion: updated.version,
            ownerId: updated.ownerId,
            // deal.lost carried no accountId/currency at all, so "lost deals by
            // account industry" could never join, and lost value was untotalled
            // in any non-USD tenant.
            accountId: updated.accountId,
            stageId: updated.stageId,
            pipelineId: updated.pipelineId,
            currency: updated.currency,
            reason: updated.lostReason!,
            amount: decimalToNumber(updated.amount),
            expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
            probability: updated.probability,
          },
        });
      } else if (statusTransition === 'reopen') {
        await producer.publish(TOPICS.DEALS, {
          type: 'deal.reopened',
          tenantId,
          payload: {
            dealId: updated.id,
            dealVersion: updated.version,
            ownerId: updated.ownerId,
            accountId: updated.accountId,
            stageId: updated.stageId,
            pipelineId: updated.pipelineId,
            currency: updated.currency,
            expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
            probability: updated.probability,
            forecastCategory: updated.forecastCategory,

            previousStatus: existing.status,
            status: updated.status,
          },
        });
      }

      return updated;
    },

    /**
     * Marks a deal as won: sets `status=WON`, `actualCloseDate=now`, and
     * probability=100. Publishes `deal.won` to `TOPICS.DEALS` so downstream
     * services (finance, analytics, notifications) can react.
     */
    async markDealWon(tenantId: string, id: string, accepted?: {total:number; currency:string}): Promise<Deal> {
      const existing = await loadDealOrThrow(tenantId, id);
      if (existing.status === 'OPEN' && !accepted) accepted = await acceptedValue(existing);
      if (existing.status === 'OPEN' && regulated(existing.pipeline) && accepted && accepted.total !== Number(existing.amount)) {
        throw new BusinessRuleError('The accepted total must match the independently approved deal value.');
      }
      if (accepted) {
        if (accepted.currency !== existing.currency || !Number.isFinite(accepted.total) || accepted.total < 0)
          throw new BusinessRuleError('Accepted quote must match the deal currency.');
        existing.amount = new Prisma.Decimal(accepted.total);
      }
      if (existing.status === 'WON') {
        return existing;
      }
      if (existing.status === 'LOST') {
        throw new BusinessRuleError('Cannot mark a lost deal as won');
      }

      await requireRegulatedReview(prisma, existing);
      // The destination must exist so closure cannot bypass Blueprint validation.
      const wonStage = await prisma.stage.findFirst({
        where: { tenantId, pipelineId: existing.pipelineId, isWon: true, deletedAt: null },
        orderBy: { order: 'asc' },
      });
      if (!wonStage) throw new BusinessRuleError('Configure a Won stage in this pipeline before closing the deal.');
      if (wonStage.id !== existing.stageId) {
        const [contacts, activities] = await Promise.all([
          prisma.dealContact?.findMany
            ? prisma.dealContact.findMany({ where: { dealId: id }, include: { contact: true } })
            : Promise.resolve([]),
          prisma.activity?.findMany
            ? prisma.activity.findMany({ where: { dealId: id, tenantId } })
            : Promise.resolve([]),
        ]);
        const safeContacts = contacts ?? [];
        const safeActivities = activities ?? [];
        requireStageEvidence(wonStage.requiredFields, { ...existing, contactIds: safeContacts.map(c => c.contactId) });
        await assertValidStageTransition(
          tenantId,
          existing.pipelineId,
          existing.stageId,
          wonStage.id,
          {
            ...blueprintEvidence(existing),
            amount: Number(existing.amount),
            name: existing.name,
            expectedCloseDate: existing.expectedCloseDate?.toISOString(),
            probability: existing.probability,
            contactId: safeContacts.find(c => c.isPrimary)?.contactId,
            linkedContacts: safeContacts.map(c => ({ id: c.contactId })),
            completedActivityTypes: safeActivities
              .filter(a => a.status === 'COMPLETED')
              .map(a => a.type),
            activities: safeActivities.map(a => ({
              type: a.type,
              completed: a.status === 'COMPLETED',
            })),
          },
          { toStageIsTerminal: true }
        );
      }

      await enforceValidationRules(prisma, tenantId, 'deal', { ...existing, stageId: wonStage.id, status: 'WON', probability: 100, forecastCategory: 'CLOSED' });
      const updated = await prisma.deal.update({
        where: { id, tenantId, version: existing.version, ...(regulated(existing.pipeline) && {updatedAt:existing.updatedAt}) },
        data: {
          status: 'WON',
          ...(accepted ? {amount: existing.amount} : {}),
          actualCloseDate: new Date(),
          probability: 100,
          forecastCategory: 'CLOSED',
          stageId: wonStage.id,
          stageEnteredAt: new Date(),
          version: { increment: 1 },
        },
      });

      // Additive: include deal-team splits so incentive-service can credit
      // revenue/overlay splits on win. Fail-open — never block the win event.
      let teamSplits: Array<{
        userId: string;
        role: string;
        splitType: string;
        splitPercent: number;
      }> = [];
      try {
        const rows = await prisma.dealTeam.findMany({ where: { tenantId, dealId: id } });
        teamSplits = rows.map((r) => ({
          userId: r.userId,
          role: r.role,
          splitType: r.splitType,
          splitPercent: Number(r.splitPercent.toFixed(2)),
        }));
      } catch {
        teamSplits = [];
      }

      await producer.publish(TOPICS.DEALS, {
        type: 'deal.won',
        tenantId,
        payload: {
          primaryContactId: await primaryContactId(tenantId, updated.id),
          dealId: updated.id,
          dealVersion: updated.version,
          ownerId: updated.ownerId,
          accountId: updated.accountId,
          stageId: updated.stageId,
          pipelineId: updated.pipelineId,

          amountExact: updated.amount.toString(),
          amount: decimalToNumber(updated.amount),
          currency: updated.currency,
          expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
          probability: updated.probability,
          teamSplits,
        },
      });

      return updated;
    },

    /**
     * Marks a deal as lost: sets `status=LOST`, `actualCloseDate=now`,
     * stores `lostReason` and `lostDetail`. Publishes `deal.lost`.
     */
    async markDealLost(
      tenantId: string,
      id: string,
      reason: string,
      detail?: string
    ): Promise<Deal> {
      const existing = await loadDealOrThrow(tenantId, id);
      if (existing.status === 'LOST') {
        return existing;
      }
      if (existing.status === 'WON') {
        throw new BusinessRuleError('Cannot mark a won deal as lost');
      }

      reason = reason.trim();
      if (!reason || reason === 'Moved to lost stage') throw new BusinessRuleError('Provide a loss reason before closing this deal.');
      const lostStage = await prisma.stage.findFirst({
        where: { tenantId, pipelineId: existing.pipelineId, isLost: true, deletedAt: null },
        orderBy: { order: 'asc' },
      });
      if (!lostStage) throw new BusinessRuleError('Configure a Lost stage in this pipeline before closing the deal.');
      if (lostStage.id !== existing.stageId) {
        const [contacts, activities] = await Promise.all([
          prisma.dealContact?.findMany
            ? prisma.dealContact.findMany({ where: { dealId: id }, include: { contact: true } })
            : Promise.resolve([]),
          prisma.activity?.findMany
            ? prisma.activity.findMany({ where: { dealId: id, tenantId } })
            : Promise.resolve([]),
        ]);
        const safeContacts = contacts ?? [];
        const safeActivities = activities ?? [];
        requireStageEvidence(lostStage.requiredFields, { ...existing, contactIds: safeContacts.map(c => c.contactId) });
        await assertValidStageTransition(
          tenantId,
          existing.pipelineId,
          existing.stageId,
          lostStage.id,
          {
            ...blueprintEvidence(existing),
            amount: Number(existing.amount),
            name: existing.name,
            expectedCloseDate: existing.expectedCloseDate?.toISOString(),
            probability: existing.probability,
            contactId: safeContacts.find(c => c.isPrimary)?.contactId,
            linkedContacts: safeContacts.map(c => ({ id: c.contactId })),
            completedActivityTypes: safeActivities
              .filter(a => a.status === 'COMPLETED')
              .map(a => a.type),
            activities: safeActivities.map(a => ({
              type: a.type,
              completed: a.status === 'COMPLETED',
            })),
          },
          { toStageIsTerminal: true }
        );
      }

      await enforceValidationRules(prisma, tenantId, 'deal', { ...existing, stageId: lostStage.id, status: 'LOST', probability: 0, forecastCategory: 'OMITTED', lostReason: reason, closeReason: reason, lostDetail: detail ?? null });
      const updated = await prisma.deal.update({
        where: { id, tenantId, version: existing.version, ...(regulated(existing.pipeline) && {updatedAt:existing.updatedAt}) },
        data: {
          status: 'LOST',
          actualCloseDate: new Date(),
          probability: 0,
          forecastCategory: 'OMITTED',
          lostReason: reason,
          lostDetail: detail ?? null,
          closeReason: reason,
          stageId: lostStage.id,
          stageEnteredAt: new Date(),
          version: { increment: 1 },
        },
      });

      await producer.publish(TOPICS.DEALS, {
        type: 'deal.lost',
        tenantId,
        payload: {
          dealId: updated.id,
          dealVersion: updated.version,
          ownerId: updated.ownerId,
          accountId: updated.accountId,
          stageId: updated.stageId,
          pipelineId: updated.pipelineId,
          currency: updated.currency,
          reason,
          amount: decimalToNumber(updated.amount),
          expectedCloseDate: updated.expectedCloseDate?.toISOString() ?? null,
          probability: updated.probability,
        },
      });

      return updated;
    },

    /**
     * Replaces `meddicicData` on the deal and recomputes `meddicicScore`
     * as an aggregate of per-dimension scores plus boolean identifications.
     */
    async updateMeddic(
      tenantId: string,
      id: string,
      meddicicData: MeddicicDataInput
    ): Promise<Deal> {
      await loadDealOrThrow(tenantId, id);
      const score = computeMeddicicScore(meddicicData);
      const updated = await prisma.deal.update({
        where: { id },
        data: {
          meddicicData: meddicicData as Prisma.InputJsonValue,
          meddicicScore: score,
          version: { increment: 1 },
        },
      });
      await producer.publish(TOPICS.DEALS, {
        type: 'deal.meddic_updated',
        tenantId,
        payload: {
          dealId: updated.id,
          dealVersion: updated.version,
          ownerId: updated.ownerId,
          accountId: updated.accountId,
          meddicicScore: score,
        },
      });
      return updated;
    },

    /**
     * Deterministic "scoring insights" for a deal (Section 34.2 →
     * `GET /deals/:id/scoring-insights`). Surfaces only signals that already
     * exist on the record — NO AI/ML. Delegates the health scoring to the
     * deterministic {@link computeDealHealth} engine, which weighs activity
     * recency/frequency, stage idle time vs `rottenDays`, MEDDIC completeness,
     * close-date slippage, data quality and probability alignment into a
     * 0-100 `healthScore` + label + next-best-action recommendations.
     *
     * Fully fail-open at the route layer; this method only reads existing data.
     */
    async getDealScoringInsights(tenantId: string, id: string) {
      const deal = await prisma.deal.findFirst({
        where: { id, tenantId },
        include: { stage: true },
      });
      if (!deal) {
        throw new NotFoundError('Deal', id);
      }

      const now = Date.now();
      const DAY_MS = 24 * 60 * 60 * 1000;

      // The stage-entry clock survives scoring and unrelated edits.
      const stageAgeDays = Math.max(
        0,
        Math.floor((now - deal.stageEnteredAt.getTime()) / DAY_MS)
      );
      const rottenDays = deal.stage?.rottenDays ?? null;

      // Days since the most recent activity on this deal (null if none) plus the
      // trailing-30-day activity count for the frequency signal. Both fail-open.
      const thirtyDaysAgo = new Date(now - 30 * DAY_MS);
      const [lastActivity, activityCountLast30Days, closeDatePushCount] = await Promise.all([
        prisma.activity.findFirst({
          where: { dealId: id, tenantId },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        }),
        prisma.activity.count({
          where: { dealId: id, tenantId, createdAt: { gte: thirtyDaysAgo } },
        }),
        countCloseDatePushes(tenantId, id),
      ]);
      const daysSinceLastActivity = lastActivity
        ? Math.max(0, Math.floor((now - lastActivity.createdAt.getTime()) / DAY_MS))
        : null;

      const isWon = deal.status === 'WON';
      const isLost = deal.status === 'LOST';
      const isOpen = deal.status === 'OPEN';

      const dataQualityScore = deal.dataQualityScore ?? null;
      const meddicScore = deal.meddicicScore ?? null;
      const meddic = (deal.meddicicData ?? {}) as Record<string, unknown>;
      const meddicGaps = deriveMeddicGaps(meddic);
      const stageExpectedProbability = deal.stage?.probability ?? null;

      const healthResult = computeDealHealth({
        status: deal.status,
        stageAgeDays,
        rottenDays,
        daysSinceLastActivity,
        activityCountLast30Days,
        meddicScore,
        dataQualityScore,
        probability: deal.probability,
        stageExpectedProbability,
        expectedCloseDate: deal.expectedCloseDate?.toISOString() ?? null,
        closeDatePushCount,
        stageName: deal.stage?.name ?? null,
        meddicGaps,
      });

      // Explainable AI win prediction (additive, fail-open). Recomputes +
      // persists aiWinProbability / aiInsights; a failure yields null and the
      // deterministic signals below are still returned unchanged.
      const ai = await scoreDeal(prisma, tenantId, deal.id).catch(() => null);

      return {
        dealId: deal.id,
        healthScore: healthResult.healthScore,
        health: healthResult.health,
        ai: ai
          ? {
              winProbability: ai.probability,
              score: ai.aiScore,
              insights: ai.insights,
            }
          : null,
        signals: {
          status: deal.status,
          isOpen,
          isWon,
          isLost,
          dataQualityScore,
          meddicScore,
          meddic,
          meddicGaps,
          stageId: deal.stageId,
          stageName: deal.stage?.name ?? null,
          stageAgeDays,
          rottenDays,
          isRotten:
            rottenDays != null && rottenDays > 0 ? stageAgeDays >= rottenDays : false,
          daysSinceLastActivity,
          activityCountLast30Days,
          closeDatePushCount,
          probability: deal.probability,
          stageExpectedProbability,
          amount: decimalToNumber(deal.amount),
          currency: deal.currency,
          expectedCloseDate: deal.expectedCloseDate?.toISOString() ?? null,
          subScores: healthResult.subScores,
          contributions: healthResult.contributions,
          weights: healthResult.weights,
        },
        recommendations: healthResult.recommendations,
      };
    },

    /**
     * Returns a chronological timeline (newest first) of activities and
     * notes linked to the deal, merged into a unified `TimelineEvent[]`
     * and paginated in-memory.
     */
    async getDealTimeline(
      tenantId: string,
      id: string,
      pagination: { page: number; limit: number }
    ): Promise<PaginatedResult<TimelineEvent>> {
      await loadDealOrThrow(tenantId, id);
      const { page, limit } = pagination;

      const [activities, notes] = await Promise.all([
        prisma.activity.findMany({
          where: { dealId: id, tenantId },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.note.findMany({
          where: { dealId: id, tenantId },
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
          metadata: {
            activityId: a.id,
            activityType: a.type,
            status: a.status,
            priority: a.priority,
            dueDate: a.dueDate?.toISOString(),
            outcome: a.outcome,
          },
        })),
        ...notes.map<TimelineEvent>((n) => ({
          id: `note:${n.id}`,
          type: 'NOTE',
          at: n.createdAt.toISOString(),
          title: n.isPinned ? 'Pinned note' : 'Note',
          description: n.content,
          actorId: n.authorId,
          metadata: { noteId: n.id, isPinned: n.isPinned },
        })),
      ];

      events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

      const total = events.length;
      const slice = events.slice((page - 1) * limit, page * limit);
      return toPaginatedResult(slice, total, page, limit);
    },

    /**
     * Adds a contact to a deal (both must be in the tenant). If `isPrimary`
     * is true, demotes any other primary on the same deal inside a single
     * transaction. Throws `ConflictError` if the link already exists.
     */
    async addContactToDeal(
      tenantId: string,
      dealId: string,
      contactId: string,
      role?: string,
      isPrimary = false
    ): Promise<DealContact> {
      await loadDealOrThrow(tenantId, dealId);
      const contact = await prisma.contact.findFirst({
        where: { id: contactId, tenantId },
      });
      if (!contact) {
        throw new NotFoundError('Contact', contactId);
      }

      const existing = await prisma.dealContact.findFirst({
        where: { dealId, contactId },
      });
      if (existing) {
        throw new ConflictError('DealContact', 'contactId');
      }

      // Callback form: on the tenant-scoped client an array of delegate calls
      // commits each element before the batch is rejected (A10). The demotion of
      // the previous primary and the new link stay in one transaction.
      const created = await prisma.$transaction(async (tx) => {
        if (isPrimary) {
          await tx.dealContact.updateMany({
            where: { tenantId, dealId, isPrimary: true },
            data: { isPrimary: false },
          });
        } else {
          await tx.dealContact.updateMany({
            where: { tenantId, dealId, id: '__noop__' },
            data: {},
          });
        }
        return tx.dealContact.create({
          data: {
            tenantId,
            dealId,
            contactId,
            role: role ?? null,
            isPrimary,
          },
        });
      });

      return created;
    },

    /**
     * Removes a contact from a deal. Verifies tenant access via the deal,
     * then deletes the `DealContact` join row. No-op if the link does not
     * exist (idempotent).
     */
    async removeContactFromDeal(
      tenantId: string,
      dealId: string,
      contactId: string
    ): Promise<void> {
      await loadDealOrThrow(tenantId, dealId);
      await prisma.dealContact.deleteMany({
        where: { tenantId, dealId, contactId },
      });
    },

    /**
     * Returns the contacts linked to the deal (via `DealContact`). Tenant
     * access is validated through the parent `Deal`.
     */
    async listDealContacts(
      tenantId: string,
      dealId: string
    ): Promise<DealContactWithContact[]> {
      await loadDealOrThrow(tenantId, dealId);
      return prisma.dealContact.findMany({
        where: { dealId },
        include: { contact: true },
        orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
      });
    },

  };
}

export type DealsService = ReturnType<typeof createDealsService>;
