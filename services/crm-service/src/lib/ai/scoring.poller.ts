// Guarded AI (re)scoring poller (additive, FAIL-SAFE).
//
// Mirrors the rotten-deals poller pattern: periodically (re)scores OPEN deals
// and active leads with the explainable predictive model, and runs at-risk
// detection on deals (which emits guarded `deal.at_risk` events). This keeps the
// aiWinProbability / aiConversionProbability + aiInsights columns fresh even for
// records that aren't touched via the event stream.
//
// SAFETY (identical guarantees to rotten-deals.poller.ts):
//  - the whole tick is wrapped in try/catch; a failing tick logs and returns.
//  - the interval is unref()'d so it never keeps the process alive.
//  - per-record failures are swallowed (scoreDeal/scoreLead are themselves
//    fail-open) so one bad record can't stall the tick.
//  - batched + capped so a large backlog can't monopolise the DB.

import { rawClientOf, runInTenantScope, type UnscopedClient } from '@nexus/service-utils';
import { activeTenants } from '@nexus/service-utils/prisma-tenant';
import type { CrmPrisma } from '../../prisma.js';
import type { NexusProducer } from '@nexus/kafka';
import { retrainModel, scoreDeal, scoreLead, detectAtRiskDeal } from './scoring.service.js';

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6h
const MAX_PER_TICK = 300;

export interface AiScoringPoller {
  stop(): void;
  /** Exposed for tests: one tenant's pass, return counts. */
  runOnce(tenantId: string): Promise<{ deals: number; leads: number; atRisk: number }>;
  /** Exposed for tests: one pass over every tenant that has deals or leads. */
  sweep(): Promise<{ deals: number; leads: number; atRisk: number }>;
}

async function scoreBatch(
  prisma: CrmPrisma,
  producer: NexusProducer,
  tenantId: string
): Promise<{ deals: number; leads: number; atRisk: number }> {
  // Oldest-scored first (nulls first) so we always make progress on the backlog.
  const deals = await prisma.deal.findMany({
    where: { tenantId, deletedAt: null, isWorkspaceSample: false, status: 'OPEN' },
    select: { id: true, tenantId: true },
    orderBy: [{ aiScoredAt: { sort: 'asc', nulls: 'first' } }],
    take: MAX_PER_TICK,
  });

  let dealCount = 0;
  let atRiskCount = 0;
  for (const d of deals) {
    const res = await scoreDeal(prisma, d.tenantId, d.id);
    if (res) dealCount += 1;
    const risk = await detectAtRiskDeal(prisma, d.tenantId, d.id, producer);
    if (risk.atRisk) atRiskCount += 1;
  }

  const leads = await prisma.lead.findMany({
    where: { tenantId, deletedAt: null, status: { in: ['NEW', 'ASSIGNED', 'WORKING', 'QUALIFIED'] } },
    select: { id: true, tenantId: true },
    orderBy: [{ aiScoredAt: { sort: 'asc', nulls: 'first' } }],
    take: MAX_PER_TICK,
  });
  let leadCount = 0;
  for (const l of leads) {
    const res = await scoreLead(prisma, l.tenantId, l.id);
    if (res) leadCount += 1;
  }

  return { deals: dealCount, leads: leadCount, atRisk: atRiskCount };
}

export function startAiScoringPoller(
  prisma: CrmPrisma,
  producer: NexusProducer,
  opts: { intervalMs?: number; pinClient?: UnscopedClient<object> } = {}
): AiScoringPoller {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;

  // Bound the negative cache so tenants below the sample threshold are
  // evaluated once per day, not on every scoring tick.
  const reviewAt = new Map<string, number>();
  const runOnce = async (tenantId: string): Promise<{ deals: number; leads: number; atRisk: number }> => {
    try {
      const scores = await scoreBatch(prisma, producer, tenantId);
      if ((reviewAt.get(tenantId) ?? 0) <= Date.now()) {
        if (reviewAt.size >= 10000) reviewAt.delete(reviewAt.keys().next().value!);
        reviewAt.set(tenantId, Date.now() + 86_400_000);
        for (const kind of ['lead_conversion', 'deal_win'] as const) {
          await retrainModel(prisma, tenantId, kind, 'candidate');
        }
      }
      return scores;
    } catch (err) {
      console.warn(`[ai-scoring] poller tick failed for tenant ${tenantId}; continuing`, err);
      return { deals: 0, leads: 0, atRisk: 0 };
    }
  };

  /**
   * One pass, tenant by tenant. See the note in rotten-deals.poller.ts: the old
   * wrapper left the sweep unbound, and an unbound scan under RLS returns zero rows
   * without raising, so a broken sweep looked like a healthy one.
   */
  const sweep = async (): Promise<{ deals: number; leads: number; atRisk: number }> => {
    // The raw client, not the scoped one: nexus_active_tenants is the deliberate
    // cross-tenant read, and the scoped client would refuse to run outside a scope.
    const tenants = await activeTenants(rawClientOf(opts.pinClient ?? (prisma as object)), 'Deal');
    const total = { deals: 0, leads: 0, atRisk: 0 };
    for (const tenantId of tenants) {
      const res = await runInTenantScope({ tenantId }, () => runOnce(tenantId));
      total.deals += res.deals;
      total.leads += res.leads;
      total.atRisk += res.atRisk;
    }
    return total;
  };

  const timer = setInterval(() => {
    // A rejection here is unhandled, and an unhandled rejection is fatal on Node 20:
    // `sweep()` begins with the cross-tenant read, so one missing table or one lock
    // timeout would restart the service instead of skipping a minute.
    void sweep().catch((err) => {
      // eslint-disable-next-line no-console
      console.warn('[ai-scoring] sweep failed; continuing', err);
    });
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    runOnce,
    sweep,
  };
}
