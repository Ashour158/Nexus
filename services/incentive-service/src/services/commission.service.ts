import { callInternalService } from '@nexus/service-utils';
import { Decimal } from 'decimal.js';
import type { Prisma } from '../../../../node_modules/.prisma/incentive-client/index.js';
import type { IncentivePrisma } from '../prisma.js';

function scale(currency?: string) {
  return ['KWD', 'BHD', 'OMR'].includes(currency ?? '') ? 3 : ['JPY', 'KRW'].includes(currency ?? '') ? 0 : 2;
}

/** Shape of a won deal handed to the rules engine. */
export interface WonDeal {
  dealVersion?: number;
  dealId: string;
  ownerId: string;
  amount: number | string;
  currency?: string;
  productId?: string;
  ownerRole?: string;
  /** Effective margin when the applicable plan is MARGIN-based. Missing evidence places the statement on hold. */
  marginAmount?: number | string;
  /** ISO timestamp of the win; used to derive periodMonth. Defaults to now. */
  occurredAt?: string;
  /**
   * Deal-team splits emitted by crm-service on `deal.won`. When present with at
   * least one valid REVENUE split whose percentages are sane (see
   * normalizeRevenueSplits), commission is credited per revenue-split member on
   * their proportional slice of the deal amount/margin. When absent, empty, or
   * malformed, the engine falls back to full credit for `ownerId` at 100%.
   */
  teamSplits?: TeamSplit[];
}

/** A single deal-team split member as emitted by crm-service. */
export interface TeamSplit {
  userId: string;
  role?: string;
  /** "revenue" | "overlay" (case-insensitive). */
  splitType?: string;
  /** 0-100. */
  splitPercent?: number | string;
}

/**
 * Validate + normalize teamSplits into the set of revenue-split members to
 * credit. Returns null (→ caller falls back to owner-100%) when the array is
 * absent, has no usable revenue member, or is malformed / under-allocated.
 *
 * Rules (fail-safe toward the legacy single-owner behavior):
 *  - Only REVENUE splits participate in the revenue pool. OVERLAY splits are
 *    intentionally NOT credited here (see overlay decision in the change note).
 *  - Every revenue split must have a userId and a finite percent in (0, 100].
 *  - Revenue percentages must sum to ~100 (±0.5 tolerance). If they sum to
 *    < ~100 (under-allocated) or the array is malformed, return null so the
 *    caller credits owner-100% instead of a partial amount.
 */
export function normalizeRevenueSplits(
  splits: TeamSplit[] | undefined,
): Array<{ userId: string; percent: Decimal }> | null {
  if (!Array.isArray(splits) || splits.length === 0) return null;

  const revenue: Array<{ userId: string; percent: Decimal }> = [];
  for (const s of splits) {
    const type = String(s?.splitType ?? 'revenue').toLowerCase();
    if (type !== 'revenue') continue; // overlay/other → not part of the revenue pool
    if (!s?.userId || typeof s.userId !== 'string') return null; // malformed
    let percent: Decimal;
    try {
      percent = new Decimal(String(s.splitPercent));
    } catch {
      return null; // malformed percent
    }
    if (!percent.isFinite() || percent.lte(0) || percent.gt(100)) return null;
    if (revenue.some(member => member.userId === s.userId)) return null;
    revenue.push({ userId: s.userId, percent });
  }

  if (revenue.length === 0) return null; // no revenue member → fall back to owner

  const sum = revenue.reduce((acc, r) => acc.plus(r.percent), new Decimal(0));
  // Reject under-allocation and anything outside a small tolerance around 100.
  // (Over-allocation would over-pay; under-allocation would under-pay — both
  // are safer handled as owner-100% fallback.)
  if (sum.minus(100).abs().gt(new Decimal('0.5'))) return null;

  return revenue;
}

type PlanBasis = 'REVENUE' | 'MARGIN' | 'CASH';

type Ledger = {
  dealId: string;
  settled: Record<string, string>;
  quote: { id: string; currency: string; marginTotal: string | null } | null;
};
async function ledger(tenantId: string, query: { dealId: string } | { invoiceId: string }) {
  const response = await callInternalService<{ data: Ledger | null }>({
    service: 'finance-service', tenantId, method: 'GET',
    baseUrl: process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002',
    path: '/api/v1/internal/rates/commission-receipts?' + new URLSearchParams(query),
    timeoutMs: 5000,
  });
  return response.data;
}

type Statement = NonNullable<Awaited<ReturnType<IncentivePrisma['commissionStatement']['findFirst']>>>;
const REOPENED = 'Deal reopened. Reconcile the original award.';

const REVIEW = 'Payroll review required. The new award differs from the paid plan, split or currency.';
export const STATEMENT_LIMIT = 5000;
type Tx = Prisma.TransactionClient;

// A reconciliation extract never authorizes payment. Changes to paid awards
// stay separate from new approvals, including when a new award switches currency.
export function payrollReview(rows: Statement[]) {
  const groups = new Map<string, { paid: Decimal; approved: Decimal; adjustment: Decimal }>();
  const statements = rows.map(row => {
    const totals = groups.get(row.currency) ?? { paid: new Decimal(0), approved: new Decimal(0), adjustment: new Decimal(0) };
    const amount = new Decimal(row.commissionAmount.toString());
    const adjustment = new Decimal(row.adjustmentDue.toString());
    const needsApproval = row.status === 'APPROVED' && (!row.approvedBy || row.approvedBy === row.ownerId);
    const unsupported = ['BHD', 'OMR', 'JPY', 'KRW'].includes(row.currency);
    if (row.status === 'PAID') {
      totals.paid = totals.paid.plus(amount);
      totals.adjustment = totals.adjustment.plus(adjustment);
    } else if (row.status === 'APPROVED' && !needsApproval && !unsupported && !row.holdReason && !row.disputed && adjustment.isZero()) {
      totals.approved = totals.approved.plus(amount);
    }
    groups.set(row.currency, totals);
    const evidence = row.evidence as Prisma.JsonObject | null;
    const proposed = evidence?.proposedAward as Prisma.JsonObject | undefined;
    return {
      needsApproval, settlementUnsupported: unsupported,
      statementId: row.id, dealId: row.dealId, ownerId: row.ownerId, updatedAt: row.updatedAt,
      status: row.status, approvedBy: row.approvedBy, approvedAt: row.approvedAt,
      paidBy: row.paidBy, paymentReference: row.paymentReference, disputed: row.disputed, paidAt: row.paidAt, periodMonth: row.periodMonth,
      currency: row.currency, amount: amount.toFixed(scale(row.currency)), adjustmentDue: adjustment.toFixed(scale(row.currency)),
      holdReason: row.holdReason, dealVersion: statementVersion(row),
      proposedCurrency: proposed?.currency ?? null, proposedAmount: proposed?.commissionAmount ?? null,
      proposedPeriod: proposed?.periodMonth ?? null, basis: row.basis,
      verifiedCash: (evidence?.settled as Prisma.JsonObject | undefined)?.[row.currency] ?? null,
      quoteId: evidence?.quoteId ?? null,
    };
  });
  return { purpose: 'RECONCILIATION_ONLY', statements, totals: [...groups].sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, row]) => ({ currency, paid: row.paid.toFixed(scale(currency)), approved: row.approved.toFixed(scale(currency)),
      adjustmentDue: row.adjustment.toFixed(scale(currency)) })) };
}

// One decision per tenant/deal, including closures without an eligible plan
// and reversals arriving before the first award. The lock covers first insert.
async function claimOutcome(tx: Tx, tenantId: string, dealId: string, version: number | undefined, won: boolean) {
  const dealVersion = version ?? 0;
  if (!Number.isSafeInteger(dealVersion) || dealVersion < 0) throw new Error('Invalid deal version');
  const key = JSON.stringify(['commission', tenantId, dealId]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const where = { tenantId_dealId: { tenantId, dealId } };
  const last = await tx.commissionOutcome.findUnique({ where });
  if (last) {
    if (dealVersion < last.dealVersion) return 'stale';
    if (dealVersion === last.dealVersion) {
      if (last.won === won) return 'repeat';
      // A legacy reversal may retire a legacy win. A win needs a later
      // business version to resume payment. Conflicting versions fail closed.
      if (won) return 'stale';
    }
  }
  await tx.commissionOutcome.upsert({
    where, create: { tenantId, dealId, dealVersion, won }, update: { dealVersion, won },
  });
  return 'accepted';
}

function paidEvidence(row: Statement) {
  if (row.status !== 'PAID') return {};
  const original = (row.evidence as Prisma.JsonObject | null)?.paidEvidence ?? row.evidence;
  return { paidEvidence: original };
}

function statementVersion(row: Statement): number {
  const value = (row.evidence as { dealVersion?: unknown } | null)?.dealVersion;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

async function reconcile(prisma: Tx, row: Statement, source: Ledger | null, reopened = false, version?: number) {
  const previousVersion = statementVersion(row);
  if (!reopened && row.holdReason === REVIEW) return row;
  if (row.holdReason === REOPENED) {
    if (!reopened || !version) return row;
    // Keep the high-water mark even when a later closure did not award this rep.
    return prisma.commissionStatement.update({
      where: { id: row.id, tenantId: row.tenantId, status: row.status, updatedAt: row.updatedAt, holdReason: row.holdReason },
      data: { evidence: { ...(row.evidence as Record<string, string>), dealVersion: version } },
    });
  }
  if (!reopened && (!source || source.dealId !== row.dealId || !row.bookedAmount)) return row;
  let holdReason: string | null = reopened ? REOPENED : null;
  const proposed = (row.evidence as Prisma.JsonObject | null)?.proposedAward as Prisma.JsonObject | undefined;
  let base = new Decimal(String(proposed?.bookedAmount ?? row.bookedAmount ?? 0));
  if (!reopened && row.basis === 'CASH') {
    const cleared = new Decimal(source!.settled[row.currency] ?? '0');
    if (!cleared.isFinite() || !cleared.isPositive() || !base.isFinite() || base.lte(0) || cleared.mul(100).lt(base.mul(row.settlementPercent ?? 100))) {
      holdReason = 'Cleared cash below settlement threshold';
    }
  } else if (!reopened && row.basis === 'MARGIN') {
    const quote = source!.quote;
    if (!quote?.id || quote.currency !== row.currency || quote.marginTotal == null ||
        !new Decimal(quote.marginTotal).isFinite()) {
      holdReason = 'Missing verified margin';
    } else {
      base = Decimal.max(0, quote.marginTotal);
    }
  } else if (!reopened) return row;
  base = holdReason ? new Decimal(0) : base.mul(row.splitPercent?.toString() ?? 100).div(100);
  const tiers = (row.evidence as { tiers?: Array<{ id: string; min: string | null; max: string | null; rate: string }> } | null)?.tiers ?? [];
  const selected = tiers.find(tier => (tier.min == null || base.gte(tier.min)) && (tier.max == null || base.lte(tier.max)));
  if (!holdReason && tiers.length && !selected) {
    holdReason = 'No eligible margin tier';
    base = new Decimal(0);
  }
  const rate = selected?.rate ?? row.ratePercent.toString();
  const earned = base.mul(rate).div(100).toDecimalPlaces(scale(row.currency));
  const delta = earned.minus(row.commissionAmount.toString());
  const evidence = row.evidence as { quoteId?: string; marginTotal?: string; settled?: Record<string, string> } | null;
  const sameProof = row.basis === 'CASH'
    ? new Decimal(evidence?.settled?.[row.currency] ?? 0).eq(source?.settled[row.currency] ?? 0)
    : (evidence?.quoteId ?? null) === (source?.quote?.id ?? null) &&
      (evidence?.marginTotal ?? null) === (source?.quote?.marginTotal ?? null);
  if (sameProof && holdReason === row.holdReason && (row.status === 'PAID'
    ? delta.eq(row.adjustmentDue.toString()) : delta.isZero() && base.toFixed(scale(row.currency)) === row.baseAmount.toFixed(scale(row.currency)))) return row;
  // Never rewrite paid payroll. Persist the exact reconciliation delta and
  // invalidate approvals if either entitlement or the evidence changes.
  return prisma.commissionStatement.update({
    where: { id: row.id, tenantId: row.tenantId, status: row.status, updatedAt: row.updatedAt, holdReason: row.holdReason },
    data: {
      holdReason,
      evidence: {
        ...paidEvidence(row), ...(!reopened && proposed ? { proposedAward: proposed } : {}),
        tiers, settled: source?.settled ?? {}, quoteId: source?.quote?.id ?? null,
        ...(row.basis === 'MARGIN' && { marginTotal: source?.quote?.marginTotal ?? null }),
        reopened, dealVersion: version ?? previousVersion,
      },
      ...(row.status === 'PAID' ? { adjustmentDue: delta.toFixed(scale(row.currency)) } : {
        status: 'PENDING', approvedAt: null, approvedBy: null,
        baseAmount: base.toFixed(scale(row.currency)), commissionAmount: earned.toFixed(scale(row.currency)),
        ruleId: selected?.id ?? row.ruleId, ratePercent: rate,
      }),
    },
  });
}

function periodMonthFrom(iso?: string): string {
  const ts = iso ? Date.parse(iso) : NaN;
  const d = Number.isNaN(ts) ? new Date() : new Date(ts);
  return d.toISOString().slice(0, 7); // YYYY-MM (UTC)
}

/**
 * Selects the single best-matching rule for a deal from a plan's rules.
 *
 * A rule matches when every populated scoping column matches the deal, and the
 * base amount falls within any populated tier bounds. Among matches, the rule
 * with the highest `priority` wins (ties broken by the more specific rule —
 * more populated scoping columns — then higher rate).
 */
export function selectRule(
  rules: Array<{
    id: string;
    appliesToRole: string | null;
    ownerId: string | null;
    productId: string | null;
    ratePercent: Decimal | string | number;
    tierMinAmount: Decimal | string | number | null;
    tierMaxAmount: Decimal | string | number | null;
    priority: number;
  }>,
  deal: { ownerId: string; productId?: string; ownerRole?: string; baseAmount: Decimal },
) {
  const specificity = (r: { appliesToRole: string | null; ownerId: string | null; productId: string | null }) =>
    (r.appliesToRole ? 1 : 0) + (r.ownerId ? 1 : 0) + (r.productId ? 1 : 0);

  const matches = rules.filter((r) => {
    if (r.ownerId && r.ownerId !== deal.ownerId) return false;
    if (r.productId && r.productId !== deal.productId) return false;
    if (r.appliesToRole && r.appliesToRole !== deal.ownerRole) return false;
    if (r.tierMinAmount != null && deal.baseAmount.lt(new Decimal(String(r.tierMinAmount)))) return false;
    if (r.tierMaxAmount != null && deal.baseAmount.gt(new Decimal(String(r.tierMaxAmount)))) return false;
    return true;
  });

  matches.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const sd = specificity(b) - specificity(a);
    if (sd !== 0) return sd;
    return new Decimal(String(b.ratePercent)).cmp(new Decimal(String(a.ratePercent)));
  });

  return matches[0] ?? null;
}

export function createCommissionService(prisma: IncentivePrisma) {
  return {
    // ── Plans + rules CRUD ────────────────────────────────────────────────
    async listPlans(tenantId: string) {
      return prisma.commissionPlan.findMany({
        where: { tenantId },
        include: { rules: { orderBy: { priority: 'desc' } } },
        orderBy: { createdAt: 'desc' },
      });
    },

    async getPlan(tenantId: string, id: string) {
      return prisma.commissionPlan.findFirst({
        where: { tenantId, id },
        include: { rules: { orderBy: { priority: 'desc' } } },
      });
    },

    async createPlan(
      tenantId: string,
      input: {
        name: string;
        description?: string;
        isActive?: boolean;
        basis?: PlanBasis;
        settlementPercent?: number;
        effectiveFrom?: string;
        effectiveTo?: string;
        rules?: Array<{
          appliesToRole?: string;
          ownerId?: string;
          productId?: string;
          ratePercent: string | number;
          tierMinAmount?: string | number;
          tierMaxAmount?: string | number;
          priority?: number;
        }>;
      },
    ) {
      return prisma.commissionPlan.create({
        data: {
          tenantId,
          name: input.name,
          description: input.description ?? null,
          isActive: input.isActive ?? true,
          settlementPercent: input.settlementPercent,
          basis: input.basis ?? 'REVENUE',
          effectiveFrom: input.effectiveFrom ? new Date(input.effectiveFrom) : null,
          effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
          rules: {
            create: (input.rules ?? []).map((r) => ({
              tenantId,
              appliesToRole: r.appliesToRole ?? null,
              ownerId: r.ownerId ?? null,
              productId: r.productId ?? null,
              ratePercent: new Decimal(r.ratePercent).toFixed(3),
              tierMinAmount: r.tierMinAmount === undefined ? null : new Decimal(r.tierMinAmount).toFixed(2),
              tierMaxAmount: r.tierMaxAmount === undefined ? null : new Decimal(r.tierMaxAmount).toFixed(2),
              priority: r.priority ?? 0,
            })),
          },
        },
        include: { rules: { orderBy: { priority: 'desc' } } },
      });
    },

    async updatePlan(
      tenantId: string,
      id: string,
      input: {
        name?: string;
        description?: string;
        isActive?: boolean;
        basis?: PlanBasis;
        settlementPercent?: number;
        effectiveFrom?: string | null;
        effectiveTo?: string | null;
      },
    ) {
      // Tenant guard: only update rows in this tenant.
      const existing = await prisma.commissionPlan.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      return prisma.commissionPlan.update({
        where: { id },
        data: {
          name: input.name,
          description: input.description,
          isActive: input.isActive,
          settlementPercent: input.settlementPercent,
          basis: input.basis,
          effectiveFrom:
            input.effectiveFrom === undefined ? undefined : input.effectiveFrom ? new Date(input.effectiveFrom) : null,
          effectiveTo:
            input.effectiveTo === undefined ? undefined : input.effectiveTo ? new Date(input.effectiveTo) : null,
        },
        include: { rules: { orderBy: { priority: 'desc' } } },
      });
    },

    async deletePlan(tenantId: string, id: string) {
      const existing = await prisma.commissionPlan.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      await prisma.commissionPlan.delete({ where: { id } });
      return { id };
    },

    async addRule(
      tenantId: string,
      planId: string,
      input: {
        appliesToRole?: string;
        ownerId?: string;
        productId?: string;
        ratePercent: string | number;
        tierMinAmount?: string | number;
        tierMaxAmount?: string | number;
        priority?: number;
      },
    ) {
      const plan = await prisma.commissionPlan.findFirst({ where: { tenantId, id: planId } });
      if (!plan) return null;
      return prisma.commissionRule.create({
        data: {
          planId,
          tenantId,
          appliesToRole: input.appliesToRole ?? null,
          ownerId: input.ownerId ?? null,
          productId: input.productId ?? null,
          ratePercent: new Decimal(input.ratePercent).toFixed(3),
          tierMinAmount: input.tierMinAmount === undefined ? null : new Decimal(input.tierMinAmount).toFixed(2),
          tierMaxAmount: input.tierMaxAmount === undefined ? null : new Decimal(input.tierMaxAmount).toFixed(2),
          priority: input.priority ?? 0,
        },
      });
    },

    async deleteRule(tenantId: string, ruleId: string) {
      const existing = await prisma.commissionRule.findFirst({ where: { tenantId, id: ruleId } });
      if (!existing) return null;
      await prisma.commissionRule.delete({ where: { id: ruleId } });
      return { id: ruleId };
    },

    // ── Statements read + transitions ─────────────────────────────────────
    async listStatements(
      tenantId: string,
      filter: { ownerId?: string; periodMonth?: string; status?: 'PENDING' | 'APPROVED' | 'PAID' } = {},
    ) {
      return prisma.commissionStatement.findMany({
        take: STATEMENT_LIMIT + 1,
        where: {
          tenantId,
          ownerId: filter.ownerId,
          periodMonth: filter.periodMonth,
          status: filter.status,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
    },

    async reconcileInvoice(tenantId: string, invoiceId: string) {
      const linked = await ledger(tenantId, { invoiceId });
      if (!linked) return;
      const rows = await prisma.commissionStatement.findMany({ where: { tenantId, dealId: linked.dealId, basis: 'CASH' } });
      if (!rows.some(needsFinance)) return;
      // Snapshot the statement versions before reading the money. A delayed
      // invoice lookup must not overwrite a later reconciliation.
      const source = await ledger(tenantId, { dealId: linked.dealId });
      if (!source || source.dealId !== linked.dealId) throw new Error('No matching finance evidence');
      await prisma.$transaction(async tx => {
        for (const row of rows) await reconcile(tx, row, source);
      });
    },

    async reopenDeal(tenantId: string, dealId: string, dealVersion?: number) {
      await prisma.$transaction(async tx => {
        if (await claimOutcome(tx, tenantId, dealId, dealVersion, false) !== 'accepted') return;
        const rows = await tx.commissionStatement.findMany({ where: { tenantId, dealId } });
        for (const row of rows) await reconcile(tx, row, null, true, dealVersion);
      });
    },

    async refreshStatement(tenantId: string, id: string) {
      const row = await prisma.commissionStatement.findFirst({ where: { tenantId, id } });
      if (!row || row.holdReason === REVIEW || row.holdReason === REOPENED || (row.basis !== 'CASH' && row.basis !== 'MARGIN')) return row;
      const source = await ledger(tenantId, { dealId: row.dealId });
      if (!source || source.dealId !== row.dealId) throw new Error('No matching finance evidence');
      return reconcile(prisma, row, source);
    },

    async recordDispute(tenantId: string, id: string, actor: string, resolve: boolean, note: string) {
      const row = await prisma.commissionStatement.findFirst({ where: { tenantId, id } });
      if (!row || !actor || (resolve ? actor === row.ownerId : actor !== row.ownerId)) return null;
      if (!!row.disputed !== resolve) throw new Error('Dispute state changed');
      const history = Array.isArray(row.disputeHistory) ? row.disputeHistory : [];
      return prisma.commissionStatement.update({
        where: { id, tenantId, updatedAt: row.updatedAt, disputed: resolve },
        data: {
          disputed: !resolve,
          disputeHistory: [...history, { actor, note, resolved: resolve, at: new Date().toISOString() }],
        },
      });
    },

    async approveStatement(tenantId: string, id: string, approvedBy: string) {
      const existing = await this.refreshStatement(tenantId, id);
      if (!existing) return null;
      if (existing.holdReason) throw new Error(existing.holdReason);
      if (!approvedBy || approvedBy === existing.ownerId) throw new Error('The beneficiary cannot approve their own award');
      if (existing.disputed) throw new Error('Resolve the dispute before approval');
      const repair = existing.status === 'APPROVED' && (!existing.approvedBy || existing.ownerId === existing.approvedBy);
      if (existing.status !== 'PENDING' && !repair) {
        throw new Error(`Cannot approve a statement in status ${existing.status}`);
      }
      return prisma.commissionStatement.update({
        where: { id, tenantId, updatedAt: existing.updatedAt, status: existing.status, holdReason: null, disputed: false },
        data: { status: 'APPROVED', approvedAt: new Date(), approvedBy,
          ...(repair && { disputeHistory: [
            ...(Array.isArray(existing.disputeHistory) ? existing.disputeHistory : []),
            { actor: approvedBy, at: new Date().toISOString(), resolved: true,
              note: 'Replaced invalid approval by ' + (existing.approvedBy ?? 'unknown') + ' at ' + (existing.approvedAt?.toISOString() ?? 'unknown') },
          ] }),
        },
      });
    },

    async payStatement(tenantId: string, id: string, paidBy: string,
      receipt: { amount: string; currency: string; reference: string }) {
      const existing = await this.refreshStatement(tenantId, id);
      if (!existing) return null;
      if (existing.holdReason) throw new Error(existing.holdReason);
      if (existing.adjustmentDue && !new Decimal(existing.adjustmentDue.toString()).isZero()) {
        throw new Error('Reconcile outstanding payroll adjustments before payment');
      }
      if (['BHD', 'OMR', 'JPY', 'KRW'].includes(existing.currency)) {
        throw new Error('This currency is not enabled for payroll settlement');
      }
      if (existing.status !== 'APPROVED') {
        throw new Error(`Cannot pay a statement in status ${existing.status}; approve it first`);
      }
      if (existing.disputed) throw new Error('Resolve the dispute before payment');
      if (!paidBy || !existing.approvedBy || existing.approvedBy === existing.ownerId ||
          paidBy === existing.ownerId || paidBy === existing.approvedBy) {
        throw new Error('Beneficiary, approver and payment confirmer must be different people');
      }
      if (!receipt.reference.trim() || receipt.currency !== existing.currency ||
          (receipt.amount.split('.')[1]?.length ?? 0) > scale(existing.currency) ||
          !new Decimal(existing.commissionAmount.toString()).equals(receipt.amount)) {
        throw new Error('Confirm the payment reference, exact amount and currency against payroll');
      }
      return prisma.commissionStatement.update({
        where: { id, tenantId, updatedAt: existing.updatedAt, status: existing.status, holdReason: null,
          approvedBy: existing.approvedBy, disputed: false },
        data: { status: 'PAID', paidAt: new Date(), paidBy, paymentReference: receipt.reference.trim() },
      });
    },

    // ── Rules engine: compute + persist statement(s) for a won deal ────────
    /**
     * Given a won deal, find the applicable active plan for the tenant, select
     * the best matching rule, compute the commission, and persist a
     * CommissionStatement per credited rep.
     *
     * Split-aware credit:
     *  - When `deal.teamSplits` carries a valid set of REVENUE splits (see
     *    normalizeRevenueSplits), one statement is created per revenue-split
     *    member, computed on that member's proportional slice of the base
     *    amount (e.g. amount 15000, member A 60% → base 9000; member B 40% →
     *    base 6000). Each member's rule is selected for THAT member (their own
     *    ownerId/role), so per-rep rate scoping still applies.
     *  - Otherwise (absent/empty/malformed/under-allocated splits) it falls back
     *    to the exact legacy behavior: full credit to `ownerId` at 100%.
     *
     * OVERLAY splits are intentionally not credited here — see the change note.
     *
     * Idempotent per [tenantId, dealId, ownerId]: a replayed deal.won cannot
     * double-credit any rep. Null denotes an ignored outcome so the consumer
     * can also suppress repeated contest and badge increments.
     */
    async computeForWonDeal(tenantId: string, deal: WonDeal) {
      if (!tenantId || !deal.dealId || !deal.ownerId) return null;

      const { dealId } = deal;
      const result = await prisma.$transaction(async tx => {
        const decision = await claimOutcome(tx, tenantId, dealId, deal.dealVersion, true);
        if (decision === 'stale') return null;
        const previous = await tx.commissionStatement.findMany({ where: { tenantId, dealId } });
        if (decision === 'repeat') return { rows: previous, replay: true };

        const now = deal.occurredAt ? new Date(deal.occurredAt) : new Date();
        const plans = await tx.commissionPlan.findMany({
          where: {
            tenantId,
            isActive: true,
            AND: [
              { OR: [{ effectiveFrom: null }, { effectiveFrom: { lte: now } }] },
              { OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] },
            ],
          },
          include: { rules: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });

        // Decide the set of reps to credit and each one's revenue weight.
        // Fallback (null) → owner at 100%, preserving the legacy single-owner path.
        const revenueSplits = normalizeRevenueSplits(deal.teamSplits);
        const members: Array<{ ownerId: string; ownerRole?: string; weight: Decimal; splitType: string | null }> =
          revenueSplits === null
            ? [{ ownerId: deal.ownerId, ownerRole: deal.ownerRole, weight: new Decimal(100), splitType: null }]
            : revenueSplits.map((r) => ({
                ownerId: r.userId,
                // Role scoping for split members isn't emitted per-member today;
                // reuse the deal owner's role as the best available signal.
                ownerRole: deal.ownerRole,
                weight: r.percent,
                splitType: 'REVENUE',
              }));

        const rows: Statement[] = [];
        const retired = new Map(previous.map(row => [row.ownerId, row]));
        for (const member of members) {
          const stmt = await computeMemberStatement(tx, tenantId, deal, plans, member, retired.get(member.ownerId));
          if (stmt) {
            rows.push(stmt);
            retired.delete(member.ownerId);
          }
        }
        // A newer win can arrive before its intervening reopen. Retire
        // everyone omitted from the new split, including ineligible reps.
        for (const row of retired.values()) await reconcile(tx, row, null, true, deal.dealVersion);
        return { rows, replay: false };
      });
      if (!result) return null;

      // Never wait on finance inside the write transaction. An outage leaves
      // new cash/margin statements explicitly held until replay or refresh.
      const { rows, replay } = result;
      if (rows.some(needsFinance)) {
        const source = await ledger(tenantId, { dealId }).catch(() => null);
        if (source) {
          for (const [index, row] of rows.entries()) {
            if (needsFinance(row)) rows[index] = await reconcile(prisma, row, source);
          }
        }
      }
      return replay ? null : rows;
    },
  };
}

function needsFinance(row: Statement) {
  return (row.basis === 'CASH' || row.basis === 'MARGIN') && row.holdReason !== REVIEW && row.holdReason !== REOPENED;
}

/**
 * Compute + persist a single rep's statement for a deal on their revenue slice.
 * Idempotent per [tenantId, dealId, ownerId]. Returns the statement or null when
 * no active plan/rule matches this member.
 */
async function computeMemberStatement(
  prisma: Tx,
  tenantId: string,
  deal: WonDeal,
  plans: Array<{ id: string; basis: string; settlementPercent?: number; rules: Parameters<typeof selectRule>[0] }>,
  member: { ownerId: string; ownerRole?: string; weight: Decimal; splitType: string | null },
  already?: Statement,
) {
  const weightFraction = member.weight.div(100);
  const fullRevenue = new Decimal(String(deal.amount ?? 0));

  for (const plan of plans) {
    const basis = plan.basis as PlanBasis;
    const holdReason = basis === 'MARGIN' ? 'Missing verified margin'
      : basis === 'CASH' ? 'Cleared cash below settlement threshold' : null;
    // Margin and tier eligibility come only from the verified quote.
    const fullBase = basis === 'MARGIN' ? new Decimal(0) : fullRevenue;
    // The member is credited on their proportional slice of the base amount.
    const baseAmount = fullBase.mul(weightFraction);

    // With no margin, hold the award even for tiered rules. It must
    // never fall through to a revenue plan while evidence is missing.
    const rules = basis === 'MARGIN' && holdReason
      ? plan.rules.map(r => ({ ...r, tierMinAmount: null, tierMaxAmount: null })) : plan.rules;
    const rule = selectRule(rules, {
      ownerId: member.ownerId,
      productId: deal.productId,
      ownerRole: member.ownerRole,
      baseAmount,
    });
    if (!rule) continue;

    // Snapshot every in-scope margin tier in precedence order. A late
    // quote must not use the first tier or a newly edited compensation plan.
    const tiers = [];
    if (basis === 'MARGIN') {
      const remaining = plan.rules.map(r => ({ ...r, tierMinAmount: null, tierMaxAmount: null }));
      while (remaining.length) {
        const next = selectRule(remaining, { ownerId: member.ownerId, productId: deal.productId, ownerRole: member.ownerRole, baseAmount });
        if (!next) break;
        const original = plan.rules.find(r => r.id === next.id)!;
        tiers.push({ id: next.id, min: original.tierMinAmount?.toString() ?? null,
          max: original.tierMaxAmount?.toString() ?? null, rate: next.ratePercent.toString() });
        remaining.splice(remaining.findIndex(r => r.id === next.id), 1);
      }
    }
    const ratePercent = new Decimal(String(rule.ratePercent));
    const commissionAmount = baseAmount.mul(ratePercent).div(100);

    const award = {
      tenantId,
      ownerId: member.ownerId,
      dealId: deal.dealId,
      planId: plan.id, basis, holdReason,
      evidence: { tiers, dealVersion: deal.dealVersion ?? 0 },
      bookedAmount: fullRevenue.toFixed(scale(deal.currency)), settlementPercent: plan.settlementPercent ?? 100,
      ruleId: rule.id,
      splitType: member.splitType,
      splitPercent: member.splitType === null ? null : member.weight.toFixed(3),
      baseAmount: holdReason ? new Decimal(0).toFixed(scale(deal.currency)) : baseAmount.toFixed(scale(deal.currency)),
      ratePercent: ratePercent.toFixed(3),
      commissionAmount: holdReason ? new Decimal(0).toFixed(scale(deal.currency)) : commissionAmount.toFixed(scale(deal.currency)),
      currency: deal.currency ?? 'USD',
      status: 'PENDING' as const,
      periodMonth: periodMonthFrom(deal.occurredAt),
    };
    if (!already) return prisma.commissionStatement.create({ data: award });
    const where = { id: already.id, tenantId, updatedAt: already.updatedAt, status: already.status };
    if (already.status !== 'PAID') {
      return prisma.commissionStatement.update({
        where, data: { ...award, approvedBy: null, approvedAt: null, adjustmentDue: '0.00' },
      });
    }

    // Keep the posted payroll and original evidence. A currency change
    // reverses only the paid currency, with the proposed award kept separate.
    const sameCurrency = already.currency === award.currency;
    const review = !sameCurrency || already.planId !== plan.id || already.basis !== basis ||
      already.ruleId !== rule.id || already.settlementPercent !== award.settlementPercent ||
      !new Decimal(already.ratePercent.toString()).eq(award.ratePercent) ||
      !new Decimal(already.splitPercent?.toString() ?? 100).eq(award.splitPercent ?? 100);
    const adjustmentDue = new Decimal(sameCurrency ? award.commissionAmount : 0)
      .minus(already.commissionAmount.toString()).toFixed(scale(already.currency));
    return prisma.commissionStatement.update({
      where,
      data: {
        adjustmentDue,
        holdReason: review ? REVIEW : holdReason,
        evidence: {
          ...paidEvidence(already), ...award.evidence, proposedAward: award,
        },
      },
    });
  }
  return null;
}
