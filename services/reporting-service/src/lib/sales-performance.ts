import { exportLabels } from '@nexus/service-utils';
import { summarizeDeals, type CanonicalDeal } from './canonical-deals.js';

export type SalesRow = Omit<CanonicalDeal, 'amount'> & { expectedCloseDate?: string; currency?: string; accountName?: string; ownerName?: string; amount?: number | string | null };
type Filters = { dateFrom?: string; dateTo?: string; user?: string; stage?: string; currency?: string; search?: string };

export function salesPerformance(deals: SalesRow[], filters: Filters = {}) {
  const rows = deals.map(d => ({
    id: d.id, date: (d.status === 'WON' || d.status === 'LOST' ? d.actualCloseDate : d.expectedCloseDate) ?? '',
    customer: d.accountName || 'Unavailable', customerSubtitle: d.name ?? 'Unnamed deal',
    ownerId: d.ownerId ?? '', ownerName: d.ownerName || (d.ownerId ? 'Unavailable' : 'Unassigned'),
    currency: d.currency ?? '', dealValue: d.amount == null ? null : Number(d.amount),
    status: d.status === 'WON' ? 'CLOSED WON' : d.status === 'LOST' ? 'CLOSED LOST' : 'IN PROGRESS',
    probability: d.probability ?? undefined,
  }));
  const allowed = (sel: string | undefined, value: string) => !sel || sel === 'all' || sel === value;
  const search = filters.search?.trim().toLowerCase();
  const performance = rows.filter(r => {
    const day = r.date.slice(0, 10);
    return (!filters.dateFrom || day >= filters.dateFrom) && (!filters.dateTo || (!!day && day <= filters.dateTo))
      && allowed(filters.user, r.ownerId) && allowed(filters.stage, r.status) && allowed(filters.currency, r.currency)
      && (!search || [r.customer, r.customerSubtitle, r.ownerName].some(v => v.toLowerCase().includes(search)));
  });
  const buckets = new Map<string, CanonicalDeal[]>();
  for (const r of performance) {
    if (r.dealValue == null || !Number.isFinite(r.dealValue) || !/^[A-Z]{3}$/.test(r.currency)) continue;
    const group = buckets.get(r.currency) ?? [];
    group.push({ id: r.id, amount: r.dealValue, probability: r.probability,
      status: r.status === 'CLOSED WON' ? 'WON' : r.status === 'CLOSED LOST' ? 'LOST' : 'OPEN' });
    buckets.set(r.currency, group);
  }
  const totals = Array.from(buckets, ([currency, data]) => {
    const metrics = summarizeDeals(data);
    const weightUnknown = data.some(row => row.status === 'OPEN' && row.probability == null);
    return { currency, ...metrics, weightedPipeline: weightUnknown ? null : metrics.weightedPipeline };
  });
  const wonDeals = performance.filter(r => r.status === 'CLOSED WON').length;
  const lostDeals = performance.filter(r => r.status === 'CLOSED LOST').length;
  const decided = wonDeals + lostDeals;
  const single = totals.length === 1 && totals[0]?.totalDeals === performance.length ? totals[0] : undefined;
  const asOf = new Date().toISOString();
  const incomplete = (row: typeof performance[number]) =>
    row.dealValue == null || !Number.isFinite(row.dealValue) || !/^[A-Z]{3}$/.test(row.currency);
  const won = performance.filter(row => row.status === 'CLOSED WON');
  const open = performance.filter(row => row.status === 'IN PROGRESS');
  const unknownWeights = performance.filter(row => row.status === 'IN PROGRESS' && row.probability == null).length;
  const period = [filters.dateFrom ?? 'Start', filters.dateTo ?? 'Latest'].join(' – ');
  const basis = { source:'CRM sales snapshot', asOf, period, excludedFx:0, currencyBasis:'native' };
  const tile = (total:number, unavailable:number, reason:string) => ({
    ...basis, included:total-unavailable, total,
    coverage:unavailable ? unavailable===total ? 'unavailable' : 'partial' : total ? 'complete' : 'empty',
    reason:unavailable ? reason : !total ? 'No matching records' : null,
  });
  return {
    tiles:{
      won:tile(won.length,won.filter(incomplete).length,'Missing amount or currency'),
      pipeline:tile(open.length,open.filter(incomplete).length,'Missing amount or currency'),
      weighted:tile(open.length,open.filter(row => incomplete(row) || row.probability == null).length,
        unknownWeights ? 'Probability unavailable' : 'Missing amount or currency'),
      winRate:{...tile(decided,0,''), included:decided, reason:decided ? null : 'No decided deals'},
    },
    asOf, period, excludedFx:0,
    ...single, performance, totals, territory: [], events: [], wonDeals, lostDeals, totalDeals: performance.length,
    openDeals: performance.length - decided, winRatePct: decided ? 100 * wonDeals / decided : 0,
    owners: [...new Set(rows.map(r => r.ownerId))], currencies: [...new Set(rows.map(r => r.currency).filter(Boolean))],
    source: 'crm-sales-snapshot', generatedAt: asOf,
  };
}

// Use the caller's normal read scope, sharing rules and field masks. Never fall back
// to an unscoped tenant snapshot when CRM denies a read or is unavailable.
export async function readSalesPerformance(tenantId: string, authorization: string, filters: Filters) {
  const base = (process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001').replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const response = await fetch(base + '/api/v1/deals?view=salesSnapshot&projection=report', {
    headers: { authorization, 'x-tenant-id': tenantId }, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Object.assign(new Error('Unable to load sales'), { status: response.status });
  const body = await response.json() as { data?: { data?: SalesRow[]; total?: number } };
  if (!Array.isArray(body.data?.data) || body.data.total !== body.data.data.length ||
      new Set(body.data.data.map(row => row.id)).size !== body.data.data.length) throw new Error('Incomplete sales snapshot');
  const sellers = await exportLabels(tenantId, authorization, 'user', body.data.data.map(row => row.ownerId));
  return salesPerformance(body.data.data.map(row => ({ ...row, ownerName: sellers.get(row.ownerId ?? '') || row.ownerName })), filters);
}
