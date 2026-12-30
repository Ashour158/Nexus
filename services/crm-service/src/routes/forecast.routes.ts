import { NexusError, PERMISSIONS, requirePermission, resolveRecordScope } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { FastifyInstance } from 'fastify';
import type { CrmPrisma } from '../prisma.js';
import { ratesService } from '../lib/currency.js';
import {
  forecastOpenWhere,
  forecastMoney,
  isForecastEligible,
  emptyBuckets,
  addAmounts,
  foldDeal,
  effectiveProbability,
  finalizeRep,
  fetchOrgChart,
  type OrgNode,
} from '../lib/forecast-rollup.service.js';

import { buildReadAccessContext, resolveSubordinateIds } from '../lib/access-context.js';
import { decideAccess, filterReadableRecords, loadSharingContext } from '../lib/sharing.js';
import { getReadBlockedFields } from '../lib/write-guards.js';

// The module permission alone does not grant access to every deal. Intersect
// register ownership, manual shares, hierarchy, territory and field policy
// before computing any totals, FX exclusions, stage counts or what-if IDs.
async function forecastAccess(prisma: CrmPrisma, jwt: JwtPayload, auth?: string) {
  const { tenantId } = jwt;
  const scope = resolveRecordScope(jwt.permissions ?? [], PERMISSIONS.DEALS.READ);
  const access = await buildReadAccessContext(jwt, 'deal', auth, prisma);
  const blocked = await getReadBlockedFields(prisma, tenantId, 'deal', access.roles);
  if (['amount', 'currency', 'ownerId', 'stageId', 'stage', 'status', 'expectedCloseDate',
    'actualCloseDate', 'forecastCategory', 'probability', 'aiWinProbability'].some(key => blocked.has(key))) {
    throw new NexusError('FORBIDDEN', 'Forecast requires read access to the underlying deal fields.', 403);
  }
  const admin = access.roles.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN');
  const team = access.teamIds ?? (scope === 'all' && !admin
    ? await resolveSubordinateIds(jwt, auth) : new Set([jwt.sub]));
  const policy = await loadSharingContext(prisma, tenantId, 'deal', []);
  // Whole-owner authority is narrower than the set of owners with at least
  // one shared deal. A single share must never unlock a quota or frozen book.
  const owners = scope === 'all' && decideAccess(policy, jwt, {}, 'read', team)
    ? undefined : [...team].filter(ownerId => decideAccess(policy, jwt, { ownerId }, 'read', team));
  async function visible<T extends { id: string; ownerId: string; territoryId?: string | null }>(rows: T[]) {
    const result: T[] = [];
    for (let i = 0; i < rows.length; i += 5000) {
      result.push(...await filterReadableRecords(prisma, tenantId, jwt, 'deal', rows.slice(i, i + 5000), team));
    }
    return result;
  }
  return { owners, visible, where: { tenantId, isWorkspaceSample: false, AND: [access.ownershipWhere] } };
}

const forecastFields = {
  id: true, ownerId: true, territoryId: true, amount: true, currency: true,
  status: true, expectedCloseDate: true, forecastCategory: true, probability: true,
  aiWinProbability: true, stageId: true, stage: { select: { name: true, probability: true } },
} as const;

/** Track exclusions in the same scope as the returned totals. */
async function forecastCurrency(tenantId: string, deals: Array<{currency?: string | null}>) {
  const rates = await ratesService.snapshot(tenantId);
  const codes = new Set(deals.map(d => d.currency?.toUpperCase()));
  const single = !rates.baseCurrency && codes.size === 1 ? [...codes][0] : null;
  const unresolved: Record<string, number> = {};
  const convert = async (amount: unknown, currency: unknown, exclude?: () => void) => {
    const code = String(currency || 'unknown');
    if (single && code.toUpperCase() === single) return Number(amount);
    const result = await ratesService.convertToBase(tenantId, Number(amount), code, rates);
    if (!result.resolved) { unresolved[code] = (unresolved[code] ?? 0) + 1; exclude?.(); }
    return result.baseAmount;
  };
  return { convert, info: { unresolved, fxRates: single ? { [single]: '1' } : rates.toBase, baseCurrency: rates.baseCurrency || single || null,
    fxEvidence: Object.fromEntries(Object.entries(rates.evidence ?? {}).filter(([code]) => codes.has(code))),
    fxAsOf: rates.fetchedAt ? new Date(rates.fetchedAt).toISOString() : null } };
}

function getPeriodDates(period: string): { start: Date; end: Date } {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const quarter = Math.floor(month / 3) + (period === 'next_quarter' ? 1 : 0);
  const isQuarter = period === 'this_quarter' || period === 'next_quarter';
  const startMonth = period === 'this_month' ? month : isQuarter ? quarter * 3 : 0;
  const months = period === 'this_month' ? 1 : isQuarter ? 3 : 12;
  const start = new Date(Date.UTC(year, startMonth, 1));
  const end = new Date(Date.UTC(year, startMonth + months, 1) - 1);
  return { start, end };
}

/** Accepts shorthand like `this_quarter` or quarter keys `Q2-2026`. */
export function resolveForecastWindow(periodKey: string): { start: Date; end: Date } {
  // Normalize `YYYY-Qn` (quota period convention) → `Qn-YYYY`.
  const alt = /^(\d{4})-Q([1-4])$/.exec(periodKey.trim());
  const trimmed = alt ? `Q${alt[2]}-${alt[1]}` : periodKey.trim();
  const qr = /^Q([1-4])-(\d{4})$/.exec(trimmed);
  if (qr) {
    const qi = parseInt(qr[1], 10) - 1;
    const year = parseInt(qr[2], 10);
    const start = new Date(Date.UTC(year, qi * 3, 1));
    const end = new Date(Date.UTC(year, qi * 3 + 3, 0, 23, 59, 59, 999));
    return { start, end };
  }
  const date = /^(\d{4})(?:-(0[1-9]|1[0-2]))?$/.exec(trimmed);
  if (date) {
    const month = Number(date[2] || 1) - 1;
    return { start: new Date(Date.UTC(Number(date[1]), month, 1)),
      end: new Date(Date.UTC(Number(date[1]), month + (date[2] ? 1 : 12), 1) - 1) };
  }
  return getPeriodDates(trimmed);
}

/** Load window deals + a base-currency amount map, and fold into per-owner rows. */
async function computeRepRows(
  prisma: CrmPrisma,
  tenantId: string,
  start: Date,
  end: Date,
  access: Awaited<ReturnType<typeof forecastAccess>>,
  wonSince?: Date
) {
  // Open pipeline bucketed on EXPECTED close date (never last-activity),
  // PLUS closed-won realized in the window (on ACTUAL close date) for attainment.
  const [openDeals, wonDeals] = await Promise.all([
    prisma.deal.findMany({
      where: { ...access.where, ...forecastOpenWhere(true), expectedCloseDate: { gte: start, lte: end } },
      select: forecastFields,
    }),
    prisma.deal.findMany({
      where: { ...access.where, status: 'WON', deletedAt: null, actualCloseDate: { gte: wonSince && wonSince > start ? wonSince : start, lte: end } },
      select: forecastFields,
    }),
  ]);
  const deals = await access.visible([...openDeals, ...wonDeals]);
  const fx = await forecastCurrency(tenantId, deals);

  const baseAmountByDeal = new Map<string, number>();
  const exclusions = new Map<string, { open: number; won: number }>();
  await Promise.all(
    deals.map(async (d) => {
      baseAmountByDeal.set(d.id, await fx.convert(d.amount, d.currency, () => {
        if (d.status !== 'WON' && !isForecastEligible(d)) return;
        const row = exclusions.get(d.ownerId) ?? { open: 0, won: 0 };
        row[d.status === 'WON' ? 'won' : 'open']++;
        exclusions.set(d.ownerId, row);
      }));
    })
  );

  // Post-freeze evaluation needs the original booking currency. Do not return
  // identities or amounts for individual deals to the planning service.
  const wonNative = new Map<string, Map<string, number>>();
  const bucketsByOwner = new Map<string, ReturnType<typeof emptyBuckets>>();
  for (const deal of deals) {
    if (wonSince && deal.status === 'WON') {
      const native = wonNative.get(deal.ownerId) ?? new Map<string, number>();
      const code = deal.currency.toUpperCase();
      native.set(code, addAmounts(native.get(code) ?? 0, Number(deal.amount)));
      wonNative.set(deal.ownerId, native);
    }
    const b = bucketsByOwner.get(deal.ownerId) ?? emptyBuckets();
    foldDeal(b, deal, baseAmountByDeal.get(deal.id) ?? 0);
    bucketsByOwner.set(deal.ownerId, b);
  }

  const ownerIds = [...bucketsByOwner.keys()];
  const profiles = ownerIds.length
    ? await prisma.user.findMany({
        where: { tenantId, id: { in: ownerIds } },
        select: { id: true, firstName: true, lastName: true },
      })
    : [];
  const profileMap = new Map(profiles.map((u) => [u.id, u]));

  const rows = ownerIds.map((ownerId) => {
    const profile = profileMap.get(ownerId);
    const ownerName =
      profile && `${profile.firstName}${profile.lastName}`.trim()
        ? `${profile.firstName ?? ''} ${profile.lastName ?? ''}`.trim()
        : ownerId.slice(0, 8);
    return { ...finalizeRep(ownerId, ownerName, bucketsByOwner.get(ownerId)!, fx.info.baseCurrency),
      ...(wonSince ? { wonByCurrency: Object.fromEntries(wonNative.get(ownerId) ?? []) } : {}),
      excludedFx: exclusions.get(ownerId) ?? { open: 0, won: 0 } };
  });
  rows.sort((a, b) => a.ownerName.localeCompare(b.ownerName));
  return { rows, bucketsByOwner, ...fx.info, rowsById: new Map(rows.map((r) => [r.ownerId, r])) };
}

export async function registerForecastRoutes(app: FastifyInstance, prisma: CrmPrisma): Promise<void> {
  await app.register(async (r) => {
    r.addHook('preHandler', requirePermission(PERMISSIONS.DEALS.READ));
    // Per-rep forecast: commit/best_case/pipeline/omitted/closed + weighted +
    // AI-weighted, bucketed by the deal's forecastCategory on EXPECTED close date.
    r.get('/forecast/rep-summary', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId;
      if (!tenantId)
        return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const access = await forecastAccess(prisma, jwt, req.headers.authorization);
      const { periodKey = 'this_quarter', wonSince } = req.query as { periodKey?: string; wonSince?: string };
      const { start, end } = resolveForecastWindow(periodKey);
      // Only bookings after the forecast snapshot can close its open commitment.
      const cutoff = typeof wonSince === 'string' ? new Date(wonSince) : null;
      if (wonSince !== undefined && (!cutoff || !Number.isFinite(cutoff.getTime()) ||
          cutoff.toISOString() !== wonSince || cutoff > end)) {
        return reply.code(400).send({ success: false, error: 'Choose a valid UTC cutoff before the end of the period.' });
      }
      const { rows, unresolved, baseCurrency, fxAsOf, fxRates, fxEvidence } = await computeRepRows(prisma, tenantId, start, end, access, cutoff ?? undefined);
      return reply.send({ success: true, data: rows, wonSince, unresolved, baseCurrency, fxAsOf, fxRates, fxEvidence, scopedOwners: access.owners, asOf: new Date().toISOString() });
    });

    // Tenant-wide forecast summary: category buckets + weighted + AI-weighted +
    // realized closed-won, plus per-stage breakdown. Labels are precise —
    // `committed` is forecastCategory=COMMIT (not a probability≥80 proxy).
    r.get('/forecast', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId;
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const access = await forecastAccess(prisma, jwt, req.headers.authorization);
      const { period = 'this_quarter' } = req.query as { period?: string };
      const { start, end } = resolveForecastWindow(period);

      const ownerId = (req as unknown as { user: { sub: string } }).user.sub;
      const own = emptyBuckets();

      const openDeals = await access.visible(await prisma.deal.findMany({
        where: {
          ...access.where,
          OR: [
            { ...forecastOpenWhere(true), expectedCloseDate: { gte: start, lte: end } },
            { ...forecastOpenWhere(), expectedCloseDate: null },
          ],
        },
        select: forecastFields,
      }));
      const closedDeals = await access.visible(await prisma.deal.findMany({
        where: { ...access.where, status: 'WON', deletedAt: null, actualCloseDate: { gte: start, lte: end } },
        select: { id: true, territoryId: true, ownerId: true, amount: true, currency: true },
      }));
      const fx = await forecastCurrency(tenantId, [...openDeals, ...closedDeals]);
      const baseAmountByDeal = new Map<string, number>();
      await Promise.all(
        openDeals.map(async (d) => {
          baseAmountByDeal.set(d.id, await fx.convert(d.amount, d.currency));
        })
      );

      // Category buckets (commit ⊆ best_case ⊆ pipeline) + weighted/AI over open.
      const agg = emptyBuckets();
      const unscheduled = emptyBuckets();
      const stageMap = new Map<string, { stageName: string; probability: number; buckets: ReturnType<typeof emptyBuckets> }>();
      for (const deal of openDeals) {
        const amt = baseAmountByDeal.get(deal.id) ?? 0;
        if (deal.expectedCloseDate === null) {
          foldDeal(unscheduled, deal, amt);
          continue;
        }
        foldDeal(agg, deal, amt);
        if (deal.ownerId === ownerId) foldDeal(own, deal, amt);
        if (!isForecastEligible(deal)) continue;
        const entry = stageMap.get(deal.stageId) ?? {
          stageName: deal.stage?.name || 'Unknown', probability: effectiveProbability(deal), buckets: emptyBuckets(),
        };
        foldDeal(entry.buckets, deal, amt);
        stageMap.set(deal.stageId, entry);
      }

      const stages = Array.from(stageMap.entries())
        .map(([stageId, { stageName, probability, buckets }]) => ({
          stageId, stageName, probability,
          dealCount: buckets.openDealCount,
          totalAmount: addAmounts(buckets.commit, buckets.bestCase, buckets.pipeline),
          weightedAmount: forecastMoney(buckets.weighted, fx.info.baseCurrency),
        }))
        .sort((a, b) => a.probability - b.probability);

      const closedBaseAmounts = await Promise.all(
        closedDeals.map((d) => fx.convert(d.amount, d.currency))
      );
      own.closed = closedBaseAmounts.reduce((sum, amt, i) =>
        closedDeals[i].ownerId === ownerId ? addAmounts(sum, amt) : sum, 0);
      const closed = closedBaseAmounts.reduce((s, a) => addAmounts(s, a), 0);

      const committed = agg.commit;
      const bestCase = addAmounts(agg.commit, agg.bestCase);
      const pipeline = addAmounts(agg.commit, agg.bestCase, agg.pipeline);
      const weighted = forecastMoney(agg.weighted, fx.info.baseCurrency);
      const aiWeighted = forecastMoney(agg.aiWeighted, fx.info.baseCurrency);

      return reply.send({
        success: true,
        data: {
          ...fx.info,
          own: finalizeRep(ownerId, ownerId, own, fx.info.baseCurrency),
          pipeline,
          weighted,
          aiWeighted,
          committed,
          bestCase,
          omitted: agg.omitted,
          unscheduled: {
            openDealCount: unscheduled.openDealCount,
            pipeline: addAmounts(unscheduled.commit, unscheduled.bestCase, unscheduled.pipeline),
            weighted: forecastMoney(unscheduled.weighted, fx.info.baseCurrency),
          },
          closed,
          openDealCount: agg.openDealCount,
          aiScoredCount: agg.aiScoredCount,
          stages,
        },
      });
    });

    // Manager/org-hierarchy roll-up: rep → manager → VP tree with per-node own +
    // rolled-up forecast (commit/best_case/pipeline/weighted/aiWeighted). Falls
    // back to a flat single-level tree when the org chart is unavailable.
    r.get('/forecast/hierarchy', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId;
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const access = await forecastAccess(prisma, jwt, req.headers.authorization);
      const { periodKey = 'this_quarter' } = req.query as { periodKey?: string };
      const { start, end } = resolveForecastWindow(periodKey);
      const { rowsById, bucketsByOwner, baseCurrency } = await computeRepRows(prisma, tenantId, start, end, access);

      const owners = access.owners ? new Set([...access.owners, ...rowsById.keys()]) : undefined;
      const roots = await fetchOrgChart(req.headers.authorization, tenantId);

      interface Meta { name: string; jobTitle: string | null; managerId: string | null }
      const meta = new Map<string, Meta>();
      const order: string[] = [];
      const visited = new Set<string>();
      const walk = (n: OrgNode, managerId: string | null): void => {
        if (!n?.userId || visited.has(n.userId)) return;
        visited.add(n.userId);
        if (!owners || owners.has(n.userId)) {
          meta.set(n.userId, { name: n.name ?? n.userId.slice(0, 8), jobTitle: n.jobTitle ?? null, managerId });
          order.push(n.userId);
        }
        for (const c of n.directReports ?? []) walk(c, n.userId);
      };
      for (const rt of roots) walk(rt, null);

      // Ensure every rep with deals is present even if absent from the org chart.
      for (const id of rowsById.keys()) {
        if (!meta.has(id)) {
          meta.set(id, { name: rowsById.get(id)!.ownerName, jobTitle: null, managerId: null });
          order.push(id);
        }
      }

      const childrenOf = new Map<string, string[]>();
      const rootIds: string[] = [];
      for (const id of order) {
        const m = meta.get(id)!.managerId;
        if (m && meta.has(m)) {
          const arr = childrenOf.get(m) ?? [];
          arr.push(id);
          childrenOf.set(m, arr);
        } else {
          rootIds.push(id);
        }
      }

      interface Node {
        userId: string;
        name: string;
        jobTitle: string | null;
        own: { commit: number; bestCase: number; pipeline: number; weighted: number; aiWeighted: number; closed: number };
        rolledUp: { commit: number; bestCase: number; pipeline: number; weighted: number; aiWeighted: number; closed: number; repCount: number };
        directReports: Node[];
      }
      // Sum unrounded weighted values through the whole tree before formatting each node.
      const seen = new Set<string>();
      const build = (id: string): Node => {
        seen.add(id);
        const m = meta.get(id)!;
        const rep = rowsById.get(id);
        const own = {
          commit: rep?.commitTotal ?? 0,
          bestCase: rep?.bestCaseTotal ?? 0,
          pipeline: rep?.pipelineTotal ?? 0,
          weighted: rep?.weighted ?? 0,
          aiWeighted: rep?.aiWeighted ?? 0,
          closed: rep?.closed ?? 0,
        };
        const children = (childrenOf.get(id) ?? []).filter((c) => !seen.has(c)).map(build);
        const raw = bucketsByOwner.get(id);
        const rolledUp = { ...own, weighted: raw?.weighted ?? 0, aiWeighted: raw?.aiWeighted ?? 0, repCount: rep ? 1 : 0 };
        for (const c of children) {
          rolledUp.commit = addAmounts(rolledUp.commit, c.rolledUp.commit);
          rolledUp.bestCase = addAmounts(rolledUp.bestCase, c.rolledUp.bestCase);
          rolledUp.pipeline = addAmounts(rolledUp.pipeline, c.rolledUp.pipeline);
          rolledUp.weighted = addAmounts(rolledUp.weighted, c.rolledUp.weighted);
          rolledUp.aiWeighted = addAmounts(rolledUp.aiWeighted, c.rolledUp.aiWeighted);
          rolledUp.closed = addAmounts(rolledUp.closed, c.rolledUp.closed);
          rolledUp.repCount += c.rolledUp.repCount;
        }
        return { userId: id, name: m.name, jobTitle: m.jobTitle, own, rolledUp, directReports: children };
      };
      const tree = rootIds.filter((id) => !seen.has(id)).map(build);
      const roundNode = (node: Node) => {
        node.rolledUp.weighted = forecastMoney(node.rolledUp.weighted, baseCurrency);
        node.rolledUp.aiWeighted = forecastMoney(node.rolledUp.aiWeighted, baseCurrency);
        node.directReports.forEach(roundNode);
      };
      tree.forEach(roundNode);

      return reply.send({
        success: true,
        data: { period: periodKey, orgChartAvailable: roots.length > 0, tree },
      });
    });

    // What-if / scenario: given deals to WIN (force to closed-won) and deals to
    // SLIP (push out of the period), recompute commit/weighted/AI-weighted.
    r.post('/forecast/whatif', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId;
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const access = await forecastAccess(prisma, jwt, req.headers.authorization);
      const body = (req.body ?? {}) as { periodKey?: string; winDealIds?: string[]; slipDealIds?: string[] };
      const periodKey = body.periodKey ?? 'this_quarter';
      const winSet = new Set((body.winDealIds ?? []).filter((x) => typeof x === 'string'));
      const slipSet = new Set((body.slipDealIds ?? []).filter((x) => typeof x === 'string'));
      const { start, end } = resolveForecastWindow(periodKey);

      const openDeals = await access.visible(await prisma.deal.findMany({
        where: { ...access.where, ...forecastOpenWhere(), expectedCloseDate: { gte: start, lte: end } },
        select: forecastFields,
      }));
      const fx = await forecastCurrency(tenantId, openDeals);
      const baseAmountByDeal = new Map<string, number>();
      await Promise.all(
        openDeals.map(async (d) => {
          baseAmountByDeal.set(d.id, await fx.convert(d.amount, d.currency));
        })
      );

      const base = emptyBuckets();
      const scenario = emptyBuckets();
      // Only ids that actually matched an in-window open deal contribute — echoing
      // back non-existent / out-of-window / already-closed ids would be misleading.
      const appliedWin = new Set<string>();
      const appliedSlip = new Set<string>();
      for (const deal of openDeals) {
        const amt = baseAmountByDeal.get(deal.id) ?? 0;
        if (!isForecastEligible(deal)) continue;
        const d = deal;
        foldDeal(base, d, amt);
        if (slipSet.has(deal.id)) {
          appliedSlip.add(deal.id); // slipped out of the period entirely
          continue;
        }
        if (winSet.has(deal.id)) {
          appliedWin.add(deal.id);
          foldDeal(scenario, { ...d, status: 'WON' }, amt); // force-win → closed
        } else {
          foldDeal(scenario, d, amt);
        }
      }

      const view = (b: ReturnType<typeof emptyBuckets>) => ({
        commit: b.commit,
        bestCase: addAmounts(b.commit, b.bestCase),
        pipeline: addAmounts(b.commit, b.bestCase, b.pipeline),
        weighted: forecastMoney(b.weighted, fx.info.baseCurrency),
        aiWeighted: forecastMoney(b.aiWeighted, fx.info.baseCurrency),
        closed: b.closed,
      });
      const baseView = view(base);
      const scenarioView = view(scenario);
      return reply.send({
        success: true,
        data: {
          period: periodKey,
          applied: { win: [...appliedWin], slip: [...appliedSlip] },
          base: baseView,
          scenario: scenarioView,
          delta: {
            commit: addAmounts(scenarioView.commit, -baseView.commit),
            weighted: addAmounts(scenarioView.weighted, -baseView.weighted),
            aiWeighted: addAmounts(scenarioView.aiWeighted, -baseView.aiWeighted),
            closed: addAmounts(scenarioView.closed, -baseView.closed),
          },
        },
      });
    });

    // Quota attainment: realized closed-won vs quota target per rep, for a
    // period, with open-pipeline forecast-category coverage (commit/best_case/
    // pipeline) so leadership sees gap-to-quota. `period` is both the quota
    // lookup key and the forecast window (accepts `2026-Q3`, `Q3-2026`, or
    // shorthand like `this_quarter`).
    r.get('/forecast/attainment', async (req, reply) => {
      const jwt = (req as any).user as JwtPayload;
      const tenantId = jwt.tenantId;
      if (!tenantId) return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'tenant is required', requestId: req.id } });
      const access = await forecastAccess(prisma, jwt, req.headers.authorization);
      const { period = 'this_quarter', userId } = req.query as { period?: string; userId?: string };
      const { start, end } = resolveForecastWindow(period);
      const { rowsById, baseCurrency, unresolved } = await computeRepRows(prisma, tenantId, start, end, access);

      const owners = access.owners;
      const quotaWhere: { tenantId: string; period: string; userId?: string } = { tenantId, period };
      if (userId) quotaWhere.userId = userId;
      const quotas = await prisma.quota.findMany({ where: {
        ...quotaWhere, ...(owners && { AND: [{ userId: { in: owners } }] }),
      } });
      if (!baseCurrency || Object.keys(unresolved).length || quotas.some(q => q.currency !== baseCurrency)) {
        return reply.code(503).send({ success: false, error: 'Attainment unavailable until all currencies reconcile', unresolved });
      }

      const attainment = quotas.map((quota) => {
        const target = Number(quota.target);
        const rep = quota.userId ? rowsById.get(quota.userId) : undefined;
        const actual = rep?.closed ?? 0;
        const commit = rep?.commitTotal ?? 0;
        const bestCase = rep?.bestCaseTotal ?? 0;
        const pipeline = rep?.pipelineTotal ?? 0;
        return {
          quotaId: quota.id,
          userId: quota.userId,
          teamId: quota.teamId,
          territoryId: quota.territoryId,
          period: quota.period,
          currency: quota.currency,
          target,
          actual,
          attainmentPct: target > 0 ? Math.round((actual / target) * 10000) / 100 : null,
          gap: Math.round((target - actual) * 100) / 100,
          coverage: { commit, bestCase, pipeline },
          projectedAttainmentPct: target > 0 ? Math.round(((actual + commit) / target) * 10000) / 100 : null,
        };
      });

      const totals = attainment.reduce(
        (acc, a) => {
          acc.target += a.target;
          acc.actual += a.actual;
          return acc;
        },
        { target: 0, actual: 0 }
      );

      return reply.send({
        success: true,
        data: {
          period,
          quotas: attainment,
          totals: {
            ...totals,
            attainmentPct: totals.target > 0 ? Math.round((totals.actual / totals.target) * 10000) / 100 : null,
          },
        },
      });
    });
  }, { prefix: '/api/v1' });
}
