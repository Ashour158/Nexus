'use client';

import { useState } from 'react';
import { useActivities } from '@/hooks/use-activities';
import { nextActivities } from '@/components/deals/use-deal-context';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';

type Row = {
  repId: string; rep: string; commit: number | null; best: number | null; pipeline: number | null;
  weighted: number | null; quota: number | null; quotaCurrency: string | null;
  adjustment: number | null; finalForecast: number | null; gap: number | null;
  adjustedBy?: string; adjustedAt?: string; overrideNote?: string;
  actual: number | null; attainment: number | null; reason: string | null;
};
type Report = {
  period: string; source: string; coverage: string; asOf: string | null; fxAsOf: string | null; readAt: string;
  frozenAt: string | null; excludedFx: number; baseCurrency: string | null;
  degradedReasons: string[]; forecast: Row[]; unassigned: { repId: string; openPipeline: number | null; weighted: number | null }[];
  attainmentBasis?: { reason:string | null; excludedFx:number; coverage:string };
  population: { owners: number; eligible: number; excluded: number };
  bands: { onTrack: number; atRisk: number; behind: number }; attainment: number | null;
  pace: { timeZone?: string; workingDays?: number[]; start: string; end: string; elapsed: number; total: number; expected: number };
  coaching: { repId: string; rep: string; deviation: string }[]; pipelineRisk: { repId: string; rep: string; detail: string }[];
};

export function SalesReport({ repId, month }: { repId?: string; month?: string }) {
  const [period, setPeriod] = useState(() => month || new Date().toISOString().slice(0, 7));
  const { tenantId, userId, permissions, hasPermission } = useAuthStore();
  const allowed = hasPermission('reports:read:team') && hasPermission('deals:read:team');
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ['reports', 'manager', tenantId, userId, permissions, period],
    enabled: allowed && Boolean(period),
    queryFn: async ({ signal }): Promise<Report> => {
      const res = await fetch('/api/reports/manager?period=' + encodeURIComponent(period), { signal, cache: 'no-store' });
      if (!res.ok) throw new Error(res.status === 403 ? 'Team access denied.' : 'Manager report unavailable.');
      const body = await res.json();
      if (body.data?.period !== period || !Array.isArray(body.data.forecast)) throw new Error('Incomplete manager report.');
      return body.data;
    },
    retry: false,
  });
  if (!allowed) return <p role="alert">Team report and deal access required.</p>;
  return <main className="space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        {repId && <Link href={'/reports/manager?period=' + encodeURIComponent(period)} className="text-sm text-primary">Back to Manager Dashboard</Link>}
        <h1 className="text-2xl font-semibold">{repId ? 'Seller review' : 'Manager Dashboard'}</h1>
        <p className="text-sm text-on-surface-variant">Closed-won attainment and open pipeline by owner</p>
      </div>
      <div className="flex items-center gap-3">
        <Link className="text-sm text-primary" href="/planning">View quotas</Link>
        <input type="month" aria-label="Forecast month" className="rounded-lg border border-outline-variant bg-surface px-3 py-2"
          value={period} onChange={e => setPeriod(e.target.value)} />
        <button type="button" onClick={() => void refetch()} disabled={!period} className="text-sm text-primary">Refresh</button>
      </div>
    </header>
    {error ? <p role="alert">{error.message}</p> : isLoading ? <p role="status">Loading report…</p> :
      data ? <ManagerReport report={data} repId={repId} /> : <p>Select a month.</p>}
  </main>;
}

function ManagerReport({ report, repId }: { report: Report; repId?: string }) {
  const { forecast, baseCurrency, population, bands, attainment, period } = report;
  const row = repId ? forecast.find(r => r.repId === repId) : undefined;
  const detail = (id: string) => '/reports/rep/' + encodeURIComponent(id) + '?period=' + encodeURIComponent(period);
  const coach = (rep: Row, reason: string) => '/tasks?' + new URLSearchParams({
    coach: rep.repId, name: rep.rep, period, reason,
  });
  const money = (value: number | null, currency = baseCurrency) => value == null || !currency ? 'Unavailable' :
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value);
  const date = (value: string | null) => value ? new Date(value).toLocaleString() : 'unavailable';
  const scale = 10 ** (baseCurrency ? new Intl.NumberFormat('en', { style: 'currency', currency: baseCurrency })
    .resolvedOptions().maximumFractionDigits ?? 2 : 2);
  const sum = (key: 'adjustment' | 'finalForecast' | 'commit' | 'best' | 'pipeline' | 'weighted' | 'actual' | 'quota') =>
    forecast.some(r => r[key] == null || (key === 'quota' && r.quotaCurrency !== baseCurrency)) ? null :
      forecast.reduce((n,r) => n + Math.round(r[key]! * scale), 0) / scale;
  return <>
    <section className="space-y-1 text-sm text-on-surface-variant">
      <p>{report.source} · {period} UTC · {report.coverage} · FX as of {date(report.fxAsOf)} · {report.excludedFx} deals excluded for missing rates</p>
      <p>Targets read {date(report.readAt)} · {population.owners} owners · {population.eligible} with comparable targets · {population.excluded} outside attainment bands</p>
      {report.degradedReasons.length > 0 && <p role="alert" className="text-warning">{report.degradedReasons.join(' · ')}</p>}
    </section>
    <p className="text-sm">Pace · {report.pace.elapsed} of {report.pace.total} working days elapsed ({(report.pace.workingDays ?? [1,2,3,4,5]).map(d => ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d]).join(', ')} · {report.pace.timeZone ?? 'UTC'}) · {report.pace.expected}% expected</p>
    {repId ? !row ? <p role="alert">Seller unavailable for this period or outside your reporting scope.</p> : <>
      <section className="space-y-3">
        <h2 className="font-semibold">{row.rep} · {row.repId}</h2>
        {row.reason && <p role="alert">{row.reason}</p>}
        {report.attainmentBasis?.reason && <p>Team coverage · {report.attainmentBasis.coverage} · {report.attainmentBasis.reason}</p>}
        <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[['Open pipeline', money(row.pipeline)], ['Won', money(row.actual)], ['Quota', money(row.quota, row.quotaCurrency)],
            ['Attainment', row.attainment == null ? 'Unavailable' : row.attainment + '%'], ['Remaining', money(row.gap)],
            ['Seller commit', row.commit == null ? 'Not submitted' : money(row.commit)],
            ['Adjustment', (row.adjustment && row.adjustment > 0 ? '+' : '') + money(row.adjustment)],
            ['Final forecast', money(row.finalForecast)]].map(([title, value]) =>
            <div key={title} className="rounded-lg border border-outline-variant bg-surface p-4"><dt className="text-sm">{title}</dt>
              <dd className="mt-2 text-xl font-semibold">{value}</dd></div>)}
        </dl>
        {row.adjustedBy && <p>Adjusted by {row.adjustedBy} · {date(row.adjustedAt ?? null)} · {row.overrideNote}</p>}
        <Link className="inline-block text-primary" href={coach(row, report.coaching.find(c => c.repId === repId)?.deviation ?? 'Review next steps and pipeline')}>Schedule coaching</Link>
      </section>
      <SellerWork row={row} report={report} />
    </> : <>
    <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {[
        ['Team attainment', attainment == null ? 'Unavailable' : attainment + '%'],
        ['On pace', bands.onTrack], ['At risk · 75–<100% of pace', bands.atRisk], ['Behind · below 75% of pace', bands.behind],
      ].map(([title, value]) => <article key={title} className="rounded-xl border border-outline-variant bg-surface p-4">
        <h2 className="text-sm font-medium">{title}</h2>
        <p className="my-2 text-2xl font-semibold tabular-nums">{population.eligible ? value : 'Unavailable'}</p>
        <p className="text-xs text-on-surface-variant">{report.source} · {period} · {population.eligible}/{population.owners} owners · {date(report.asOf)} · {report.attainmentBasis?.excludedFx ?? report.excludedFx} FX exclusions</p>
        {report.attainmentBasis?.reason && <p className="mt-1 text-xs">{report.attainmentBasis.coverage} · {report.attainmentBasis.reason}</p>}
      </article>)}
    </section>
    <section className="overflow-x-auto rounded-xl border border-outline-variant bg-surface p-4">
      <h2 className="mb-3 font-semibold">Forecast summary</h2>
      {forecast.length ? <table className="min-w-full text-end text-sm tabular-nums [&_td]:p-2 [&_th]:p-2">
        <thead><tr>{['Owner', 'Seller commit', 'Adjustment', 'Final forecast', 'Best case', 'Open pipeline', 'Weighted', 'Won', 'Quota', 'Attainment', 'Remaining'].map(title =>
          <th className="text-end first:text-start" key={title}>{title}</th>)}</tr></thead>
        <tbody>{forecast.map(row => <tr key={row.repId} className="border-t border-outline-variant">
          <th scope="row" className="text-start font-medium"><Link className="text-primary" href={detail(row.repId)}>{row.rep}</Link>
            <p className="text-xs text-on-surface-variant">{row.repId}</p>{row.reason && <p className="text-xs text-warning">{row.reason}</p>}</th>
          <td>{row.commit == null ? 'Not submitted' : money(row.commit)}</td>
          <td>{(row.adjustment && row.adjustment > 0 ? '+' : '') + money(row.adjustment)}
            {row.adjustedBy && <p className="max-w-52 break-words text-xs">{row.adjustedBy} · {date(row.adjustedAt ?? null)} · {row.overrideNote}</p>}</td>
          <td>{money(row.finalForecast)}{row.commit == null && <p className="text-xs">Live estimate</p>}</td><td>{money(row.best)}</td><td>{money(row.pipeline)}</td>
          <td>{money(row.weighted)}</td><td>{money(row.actual)}</td>
          <td>{row.quota == null ? 'Unset' : money(row.quota, row.quotaCurrency)}</td>
          <td>{row.attainment == null ? 'Unavailable' : row.attainment + '%'}</td><td>{money(row.gap)}</td>
        </tr>)}</tbody>
        <tfoot><tr className="border-t border-outline-variant font-semibold">
          <th className="text-start">Assigned totals</th>
          {(['commit','adjustment','finalForecast','best','pipeline','weighted','actual','quota'] as const).map(k => <td key={k}>{money(sum(k))}</td>)}<td>—</td><td>—</td>
        </tr></tfoot>
      </table> : <p>No assigned records available for this period.</p>}
      {report.unassigned.map(r => <p key={r.repId} className="mt-3 text-sm">Unassigned · {money(r.openPipeline)} open · {money(r.weighted)} weighted · excluded from owner totals</p>)}
    </section>
    <section className="space-y-2 rounded-xl border border-outline-variant bg-surface p-4 text-sm">
      <h2 className="font-semibold">Coaching and pipeline risk</h2>
      {report.coaching.map((row,i) => <p key={i}>{row.rep} · {row.repId} · {row.deviation} · <Link className="text-primary" href={detail(row.repId) + '#next-steps'}>Review next steps</Link> · <Link className="text-primary" href={coach(forecast.find(r => r.repId === row.repId)!, row.deviation)}>Schedule coaching</Link></p>)}
      {report.pipelineRisk.map((row,i) => <p key={i}><Link className="text-primary" href={detail(row.repId)}>{row.rep} · {row.repId}</Link> · {row.detail}</p>)}
      {!report.coaching.length && !report.pipelineRisk.length && <p>No alerts among the available records.</p>}
    </section>
    </>}
  </>;
}

type OpenDeal = { id: string; name: string; expectedCloseDate?: string; stage?: { name: string }; amount?: number; currency?: string };

async function readOpenDeals(ownerId: string, period: string, signal: AbortSignal) {
  const deals = new Map<string, OpenDeal>();
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ ownerId, period, page: String(page), limit: '100' });
    const res = await fetch('/api/forecast/deals?' + params, { signal, cache: 'no-store' });
    if (!res.ok) throw Error('Deal list unavailable');
    const batch: OpenDeal[] = await res.json();
    if (!Array.isArray(batch) || batch.some(deal => deals.has(deal.id))) throw Error('Deal list changed');
    batch.forEach(deal => deals.set(deal.id, deal));
    if (res.headers.get('X-Has-Next-Page') === 'false') return [...deals.values()];
    if (!batch.length || res.headers.get('X-Has-Next-Page') !== 'true') throw Error('Incomplete deal list');
  }
}

function SellerWork({ row, report }: { row: Row; report: Report }) {
  const { tenantId, userId, permissions, hasPermission } = useAuthStore();
  const scope = [tenantId, userId, permissions, row.repId, report.period];
  const canRead = hasPermission('activities:read:team') || userId === row.repId;
  const activities = useActivities({ ownerId: row.repId, calendar: true, dueAfter: report.pace.start,
    dueBefore: report.pace.end, limit: 1 }, { enabled: canRead });
  const deals = useQuery({ queryKey: ['deals', 'list', 'seller', ...scope],
    queryFn: ({ signal }) => readOpenDeals(row.repId, report.period, signal) });
  const ids = deals.data?.map(deal => deal.id) ?? [];
  const steps = useQuery({ queryKey: ['activities', 'list', 'seller', ...scope, ids],
    queryFn: ({ signal }) => nextActivities(ids, signal), enabled: canRead && ids.length > 0 });
  const [missingOnly, setMissingOnly] = useState(false);
  const complete = steps.isSuccess;
  const missing = deals.data?.filter(deal => !steps.data?.[deal.id]?.dueDate) ?? [];
  return <section id="next-steps" className="space-y-3 rounded-xl border border-outline-variant p-4 text-sm">
    <h2 className="font-semibold">Current CRM records · {report.period} UTC</h2>
    <p>Visible activities starting or due in this period · {activities.isLoading ? 'Loading…' :
      !canRead || activities.isError ? 'Unavailable' : activities.data?.total ?? 'Unavailable'}</p>
    {report.frozenAt && <p>These records are live. The totals above use the frozen forecast.</p>}
    {deals.isError ? <p role="alert">Deal list unavailable. Refresh to retry.</p> : deals.isLoading ? <p>Loading deals…</p> : <>
      <p>Visible open deals · {deals.data?.length}</p>
      {ids.length > 0 && (complete ? <label><input type="checkbox" checked={missingOnly} onChange={e => setMissingOnly(e.target.checked)} />
        {' '}Only deals without a visible dated next step ({missing.length})</label> : <p>{steps.isLoading ? 'Loading next steps…' : 'Next steps unavailable'}</p>)}
      <ul className="divide-y divide-outline-variant">{(missingOnly && complete ? missing : deals.data)?.map(deal =>
        <li key={deal.id} className="flex flex-wrap justify-between gap-2 py-2">
          <Link className="text-primary" href={'/deals/' + encodeURIComponent(deal.id)}>{deal.name || deal.id}</Link>
          <span>{deal.stage?.name} · {deal.expectedCloseDate?.slice(0,10)} · {deal.amount == null ? 'Unavailable' : String(deal.amount) + ' ' + (deal.currency ?? '')}</span>
          {complete && <span>{steps.data[deal.id]?.dueDate?.slice(0,10) ?? 'No dated step visible'}</span>}
        </li>)}</ul>
    </>}
  </section>;
}
