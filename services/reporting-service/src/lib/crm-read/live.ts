import { Decimal } from 'decimal.js';
import { visibleDeals, isOpenDeal } from '../canonical-deals.js';
import { amount, num, text, type SalesReportParams, type SalesReportRun } from './types.js';

export async function liveSales(key: string, auth: string | undefined, params: SalesReportParams): Promise<SalesReportRun> {
  if (!auth) throw Error('No user context');
  const { from, to, ownerId, pipelineId } = params;
  if (key === 'activity-volume') {
    const counts = new Map<string, number>();
    const seen = new Set<string>();
    for (let page = 1; ; page++) {
      const url = (process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001') + '/api/v1/activities?page=' + page + '&limit=100';
      const response = await fetch(url, { headers: { authorization: auth }, redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error('Activity report unavailable');
      const { data } = await response.json() as { data: { data: { id: string; type: string; ownerId: string; createdAt: string }[]; total: number } };
      for (const row of data.data) {
        if (seen.has(row.id)) throw Error('Activity list changed');
        seen.add(row.id);
        const time = Date.parse(row.createdAt);
        if (time >= +from && time <= +to && (!ownerId || row.ownerId === ownerId)) {
          counts.set(row.type, (counts.get(row.type) ?? 0) + 1);
        }
      }
      if (seen.size === data.total || data.data.length < 100) break;
      if (page >= 1000) throw Error('Activity report limit reached');
    }
    return { queries: [], sections: [{ key, title:'Activities created in period', columns:[text('type','Activity'), num('count','Count')],
      rows: Array.from(counts, ([type, count]) => ({type, count})) }] };
  }

  const rows = await visibleDeals(auth, new Date(0), to, pipelineId ?? undefined);
  const buckets = new Map<string, { count:number; value:Decimal; weighted:Decimal; won:number; days:number; missing:number }>();
  const closed = key === 'win-rate' || key === 'velocity';
  for (const row of rows) {
    if (ownerId && row.ownerId !== ownerId) continue;
    if (closed) {
      const date = Date.parse(row.actualCloseDate ?? '');
      if (!['WON','LOST'].includes(row.status ?? '') || !(date >= +from && date <= +to)) continue;
      if (key === 'velocity' && row.status !== 'WON') continue;
    } else if (!isOpenDeal(row)) continue;
    const label = (closed ? 'Closed' : row.stage) + ' · ' + (row.currency ?? 'Unspecified');
    const bucket = buckets.get(label) ?? { count:0, value:new Decimal(0), weighted:new Decimal(0), won:0, days:0, missing:0 };
    bucket.count++;
    if (row.status === 'WON') bucket.won++;
    if (row.amount == null || !row.currency) bucket.missing++;
    else {
      bucket.value = bucket.value.plus(row.amount);
      bucket.weighted = bucket.weighted.plus(new Decimal(row.amount).times(Math.min(100, Math.max(0, Number(row.probability ?? 0)))).div(100));
    }
    if (key === 'velocity') bucket.days += Math.max(0, Date.parse(row.actualCloseDate!) - Date.parse(row.createdAt!)) / 86400000;
    buckets.set(label,bucket);
  }
  const metric = key === 'win-rate' ? num('metric','Win rate %') : key === 'velocity' ? num('metric','Mean days to win') :
    amount('metric', key === 'forecast' ? 'Weighted pipeline' : 'Open amount');
  return { queries: [], sections: [{
    key, title:closed ? 'Deals closed in period' : 'Current open pipeline by stage and currency',
    columns:[text('label','Stage · Currency'),num('count','Deals'),metric],
    rows:Array.from(buckets, ([label,b])=>({label,count:b.count,metric:
      key === 'win-rate' ? 100*b.won/b.count : key === 'velocity' ? b.days/b.count :
      b.missing ? null : (key === 'forecast' ? b.weighted : b.value).toString()})),
  }] };
}
