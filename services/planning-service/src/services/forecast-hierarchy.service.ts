import { Decimal } from 'decimal.js';
import type { JwtPayload } from '@nexus/shared-types';
import type { PlanningPrisma } from '../prisma.js';
import type { OrgNode } from '../lib/org-subtree.js';
import { readLedger, type Ledger, type RepRow } from './forecast-ledger.js';

function metrics(rows: RepRow[], currency: string | null) {
  const scale = (code: string | null) => ['KWD','BHD','OMR','JOD','TND'].includes(code ?? '') ? 3 : ['JPY','KRW'].includes(code ?? '') ? 0 : 2;
  const quotaCurrency = rows.length === 1 ? rows[0]?.quotaCurrency ?? currency : currency;
  function sum(field: 'finalForecast' | 'bestCase' | 'openPipeline' | 'weighted' | 'aiWeighted' | 'actual' | 'quota') {
    if (rows.some(row => row[field] == null)) return null;
    return rows.reduce((acc, row) => acc.plus(row[field]!), new Decimal(0)).toFixed(scale(field === 'quota' ? quotaCurrency : currency));
  }
  const quota = rows.length && rows.every(row => row.quotaCurrency === quotaCurrency) ? sum('quota') : null;
  const actual = sum('actual');
  const comparable = currency && quotaCurrency === currency && quota != null && actual != null && Number(quota) > 0;
  return {
    commit: sum('finalForecast'), bestCase: sum('bestCase'), pipeline: sum('openPipeline'),
    weighted: sum('weighted'), aiWeighted: sum('aiWeighted'), actual, quota, quotaCurrency, repCount: rows.length,
    attainmentPct: comparable ? new Decimal(actual!).div(quota!).mul(100).toFixed(2) : null,
    gapToQuota: comparable ? Decimal.max(new Decimal(quota!).minus(actual!), 0).toFixed(scale(currency)) : null,
  };
}

export interface HierarchyNode {
  userId: string;
  name: string;
  jobTitle: string | null;
  own: ReturnType<typeof metrics>;
  rolledUp: ReturnType<typeof metrics>;
  directReports: HierarchyNode[];
}

export function buildHierarchy(ledger: Ledger) {
  const { reps, chart, baseCurrency, period, asOf, fxAsOf, degradedReasons } = ledger;
  const byId = new Map(reps.map(rep => [rep.repId, rep]));
  const seen = new Set<string>();
  function build(node: OrgNode, parentRows: RepRow[]): HierarchyNode[] {
    if (seen.has(node.userId)) return [];
    seen.add(node.userId);
    const rep = byId.get(node.userId);
    const own = rep ? [rep] : [];
    const rows = [...own];
    const directReports = (node.directReports ?? []).flatMap(child => build(child, rows));
    if (!rows.length) return [];
    parentRows.push(...rows);
    return [{
      userId: node.userId, name: node.name || rep?.repName || 'Team member', jobTitle: node.jobTitle ?? null,
      own: metrics(own, baseCurrency), rolledUp: metrics(rows, baseCurrency), directReports,
    }];
  }
  const tree = chart.flatMap(node => build(node, []));
  for (const rep of reps) {
    if (!seen.has(rep.repId)) tree.push(...build({ userId: rep.repId, name: rep.repName }, []));
  }
  return {
    period, baseCurrency, asOf, fxAsOf, fxEvidence: ledger.fxEvidence ?? {},
    orgChartAvailable: chart.length > 0, degraded: Boolean(degradedReasons.length),
    degradedReasons, tree, grandTotal: metrics(reps, baseCurrency), unassigned: ledger.unassigned,
  };
}

export function createForecastHierarchyService(prisma: PlanningPrisma) {
  return {
    async getHierarchyRollup(jwt: JwtPayload, period: string, bearer = '') {
      const ledger = await readLedger(prisma, jwt, period, bearer);
      return { ...buildHierarchy(ledger), frozenAt: ledger.frozenAt };
    },
  };
}

export type ForecastHierarchyService = ReturnType<typeof createForecastHierarchyService>;
