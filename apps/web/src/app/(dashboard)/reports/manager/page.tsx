'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';

type Row = {
  repId: string; rep: string; commit: number | null; best: number | null; pipeline: number | null;
  weighted: number | null; quota: number | null; quotaCurrency: string | null;
  actual: number | null; attainment: number | null; reason: string | null;
};
type Report = {
  period: string; source: string; coverage: string; asOf: string | null; fxAsOf: string | null; readAt: string;
  frozenAt: string | null; excludedFx: number; baseCurrency: string | null;
  degradedReasons: string[]; forecast: Row[]; unassigned: { repId: string; openPipeline: number | null; weighted: number | null }[];
  attainmentBasis?: { reason:string | null; excludedFx:number; coverage:string };
  population: { owners: number; eligible: number; excluded: number };
  bands: { onTrack: number; atRisk: number; behind: number }; attainment: number | null;
  coaching: { rep: string; deviation: string }[]; pipelineRisk: { rep: string; detail: string }[];
};

export default function ManagerDashboardPage() {
  const [period, setPeriod] = useState(() => new Date().toISOString().slice(0, 7));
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
        <h1 className="text-2xl font-semibold">Manager Dashboard</h1>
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
      data ? <ManagerReport report={data} /> : <p>Select a month.</p>}
  </main>;
}

function ManagerReport({ report }: { report: Report }) {
  const { forecast, baseCurrency, population, bands, attainment, period } = report;
  const money = (value: number | null, currency = baseCurrency) => value == null || !currency ? 'Unavailable' :
    new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 2 }).format(value);
  const date = (value: string | null) => value ? new Date(value).toLocaleString() : 'unavailable';
  const sum = (key: 'commit' | 'best' | 'pipeline' | 'weighted' | 'actual' | 'quota') =>
    forecast.some(r => r[key] == null || (key === 'quota' && r.quotaCurrency !== baseCurrency)) ? null :
      forecast.reduce((n,r) => n + Math.round(r[key]! * 100), 0) / 100;
  return <>
    <section className="space-y-1 text-sm text-on-surface-variant">
      <p>{report.source} · {period} UTC · {report.coverage} · FX as of {date(report.fxAsOf)} · {report.excludedFx} deals excluded for missing rates</p>
      <p>Targets read {date(report.readAt)} · {population.owners} owners · {population.eligible} with comparable targets · {population.excluded} outside attainment bands</p>
      {report.degradedReasons.length > 0 && <p role="alert" className="text-warning">{report.degradedReasons.join(' · ')}</p>}
    </section>
    <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {[
        ['Team attainment', attainment == null ? 'Unavailable' : attainment + '%'],
        ['On track · 75% or more', bands.onTrack], ['At risk · 25% to under 75%', bands.atRisk], ['Behind · under 25%', bands.behind],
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
        <thead><tr>{['Owner', 'Commit', 'Best case', 'Open pipeline', 'Weighted', 'Won', 'Quota', 'Attainment'].map(title =>
          <th className="text-end first:text-start" key={title}>{title}</th>)}</tr></thead>
        <tbody>{forecast.map(row => <tr key={row.repId} className="border-t border-outline-variant">
          <th scope="row" className="text-start font-medium">{row.rep}{row.reason && <p className="text-xs text-warning">{row.reason}</p>}</th>
          <td>{money(row.commit)}</td><td>{money(row.best)}</td><td>{money(row.pipeline)}</td>
          <td>{money(row.weighted)}</td><td>{money(row.actual)}</td>
          <td>{row.quota == null ? 'Unset' : money(row.quota, row.quotaCurrency)}</td>
          <td>{row.attainment == null ? 'Unavailable' : row.attainment + '%'}</td>
        </tr>)}</tbody>
        <tfoot><tr className="border-t border-outline-variant font-semibold">
          <th className="text-start">Assigned totals</th>
          {(['commit','best','pipeline','weighted','actual','quota'] as const).map(k => <td key={k}>{money(sum(k))}</td>)}<td>—</td>
        </tr></tfoot>
      </table> : <p>No assigned records available for this period.</p>}
      {report.unassigned.map(r => <p key={r.repId} className="mt-3 text-sm">Unassigned · {money(r.openPipeline)} open · {money(r.weighted)} weighted · excluded from owner totals</p>)}
    </section>
    <section className="space-y-2 rounded-xl border border-outline-variant bg-surface p-4 text-sm">
      <h2 className="font-semibold">Coaching and pipeline risk</h2>
      {report.coaching.map((row,i) => <p key={i}>{row.rep} · {row.deviation} · <Link className="text-primary" href={'/tasks?subject=' + encodeURIComponent('Coaching with ' + row.rep)}>Schedule coaching</Link></p>)}
      {report.pipelineRisk.map((row,i) => <p key={i}>{row.rep} · {row.detail}</p>)}
      {!report.coaching.length && !report.pipelineRisk.length && <p>No alerts among the available records.</p>}
    </section>
  </>;
}
