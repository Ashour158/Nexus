import type { ReportingPrisma } from '../prisma.js';
import {
  dealAmount,
  isLostDeal,
  isWonDeal,
  type CanonicalDeal,
} from './canonical-deals.js';

export type FunnelStage = {
  stage: string;
  stageId?: string;
  pipelineId?: string;
  count: number;
  totalValue: number;
  nativeValues?: Record<string, number>;
  avgDaysInStage: number;
  conversionRate: number;
  dropOffRate: number;
};

export type FunnelReport = {
  pipelineId: string | null;
  period: { from: string; to: string };
  stages: FunnelStage[];
  totalDeals: number;
  totalWon: number;
  totalLost: number;
  overallConversionRate: number;
  avgSalesCycledays: number;
};

const DAY_MS = 86_400_000;

// Scoped CRM snapshots supply the caller's pipeline definitions. Never mix
// unrelated progressions, even when teams use identical stage labels.
function configuredFunnel(deals: CanonicalDeal[]): FunnelStage[] {
  const pipelines = new Map<string, CanonicalDeal[]>();
  for (const d of deals) {
    const key = d.pipelineId ?? '';
    if (!pipelines.has(key)) pipelines.set(key, []);
    pipelines.get(key)!.push(d);
  }
  const open: FunnelStage[] = [];
  const closed: FunnelStage[] = [];
  for (const [pipelineId, rows] of pipelines) {
    const definitions = [...(rows[0]?.pipelineStages ?? [])].sort((a,b) => (a.order ?? 0) - (b.order ?? 0));
    const byStage = new Map(definitions.map(s => [s.id, s]));
    const progression = definitions.filter(s => !s.isWon && !s.isLost);
    const reached = Array<number>(progression.length + 1).fill(0);
    const members = new Map<string, CanonicalDeal[]>(definitions.map(s => [s.id, []]));
    for (const d of rows) {
      const id = d.stageId ?? '';
      if (!members.has(id)) members.set(id, []);
      members.get(id)!.push(d);
      const index = isWonDeal(d) ? progression.length : Math.max(0, progression.findIndex(s => s.id === id));
      for (let i = 0; i <= index; i++) reached[i]++;
    }
    for (const [stageId, occupants] of members) {
      const def = byStage.get(stageId);
      const i = progression.findIndex(s => s.id === stageId);
      const conversion = i >= 0 && reached[i] ? Math.round(1000 * reached[i + 1] / reached[i]) / 10 : 0;
      const nativeValues: Record<string, number> = {};
      let days = 0;
      for (const d of occupants) {
        if (d.amount != null && d.currency && /^[A-Z]{3}$/.test(d.currency)) {
          nativeValues[d.currency] = (nativeValues[d.currency] ?? 0) + dealAmount(d);
        }
        const start = Date.parse(d.stageEnteredAt ?? d.updatedAt ?? d.createdAt ?? '');
        const end = Date.parse(d.wonAt ?? d.lostAt ?? d.actualCloseDate ?? '') || Date.now();
        if (Number.isFinite(start)) days += Math.max(0, end-start) / DAY_MS;
      }
      const name = def?.name ?? occupants[0]?.stage ?? 'Unspecified';
      const terminal = def ? def.isWon || def.isLost : occupants.every(d => isWonDeal(d) || isLostDeal(d));
      (terminal ? closed : open).push({
        pipelineId, stageId, stage: pipelines.size > 1 && rows[0]?.pipelineName ? rows[0].pipelineName + ' · ' + name : name,
        count: occupants.length, nativeValues,
        totalValue: Object.keys(nativeValues).length === 1 ? Object.values(nativeValues)[0]! : 0,
        avgDaysInStage: occupants.length ? Math.round(days / occupants.length) : 0,
        conversionRate:conversion, dropOffRate: i >= 0 && reached[i] ? 100 - conversion : 0,
      });
    }
  }
  return [...open, ...closed];
}

export async function buildFunnelReport(
  _prisma: ReportingPrisma,
  _tenantId: string,
  from: Date,
  to: Date,
  pipelineId: string | undefined,
  deals: CanonicalDeal[]
): Promise<FunnelReport> {
  const won = deals.filter(isWonDeal);
  const lost = deals.filter(isLostDeal);
  const cycles = won.map(d => (Date.parse(d.wonAt ?? d.actualCloseDate ?? '') - Date.parse(d.createdAt ?? '')) / DAY_MS)
    .filter(n => Number.isFinite(n) && n >= 0);
  return {
    pipelineId: pipelineId ?? null, period:{ from:from.toISOString(), to:to.toISOString() },
    stages:configuredFunnel(deals), totalDeals:deals.length, totalWon:won.length,totalLost:lost.length,
    overallConversionRate: Math.round(1000 * won.length / (won.length + lost.length || 1)) / 10,
    avgSalesCycledays: Math.round(cycles.reduce((a,b)=>a+b,0) / (cycles.length || 1)),
  };
}
