'use client';

import { accessDenied } from '@/lib/access-denied';

import { apiClients } from '@/lib/api-client';
import { usePipelines } from '@/hooks/use-pipelines';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { DATASETS, type Dataset, type ReportSpec } from '@/lib/bi-types';
import { runAdHocReport } from '@/hooks/use-bi';
import { useAuthStore } from '@/stores/auth.store';
import { STARTER_TEMPLATES } from './reports/builder/starters';

export function startingDataset(roles: string[]): Dataset {
  if (roles.some(role => /support|service/i.test(role))) return 'tickets';
  if (roles.some(role => /finance|billing|accountant|cfo/i.test(role))) return 'invoices';
  if (roles.some(role => /marketing|sdr/i.test(role))) return 'leads';
  return 'deals';
}

// Keep quick comparisons to counts, including in multi-currency workspaces.
export function countChart(dataset: Dataset): ReportSpec | undefined {
  const template = STARTER_TEMPLATES.find(t => t.dataset === dataset);
  const measure = template?.measures.find(m => m.agg === 'count');
  if (!measure || !template) return;
  return {
    dataset, perRecord: true, dimensions: template.dimensions,
    measures: [{ field: measure.field, agg: 'count', alias: 'record_count' }],
    limit: 10,
    sort: [{ field: dataset === 'invoices' ? 'occurred_at_month' : 'record_count', dir: 'desc' }],
  };
}

export function AnalyticsExplorer() {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const roles = useAuthStore(s => s.roles);
  const canRun = useAuthStore(s => s.hasPermission('analytics:export'));
  const permissions = useAuthStore(s => s.permissions);
  const [selected, select] = useState<Dataset>();
  const dataset = selected ?? startingDataset(roles);
  const template = STARTER_TEMPLATES.find(t => t.dataset === dataset);
  const spec = countChart(dataset);
  const canReadDeals = useAuthStore(s => s.hasPermission('deals:read'));
  const pipelines = usePipelines(canReadDeals && dataset === 'deals');
  const stages = new Map((pipelines.data ?? []).flatMap(p => (p.stages ?? []).map(stage => [stage.id, stage.name] as const)));
  const query = useQuery({
    queryKey: ['analytics', 'quick-chart', tenant, user, roles, permissions, dataset, dataset === 'deals' ? pipelines.dataUpdatedAt : null],
    enabled: Boolean(canRun && spec && tenant && user),
    retry: false,
    queryFn: async () => {
      if (!spec) throw new Error('Choose a chart');
      // Resolve stage counts against the same record-level grants as the register.
      if (dataset === 'deals' && canReadDeals) {
        const snapshot = await apiClients.deals.get<{ data: {stageId?: string}[] }>('/deals', {
          params: { view: 'salesSnapshot', limit: 100 },
        });
        const counts = new Map<string,number>();
        for (const deal of snapshot.data) {
          const label = stages.get(deal.stageId ?? '') ?? 'Unspecified';
          counts.set(label, (counts.get(label) ?? 0) + 1);
        }
        return Array.from(counts, ([label,count]) => ({label,count})).sort((a,b) => b.count - a.count);
      }
      const report = await runAdHocReport(spec);
      if (report.analyticsAvailable === false || !Array.isArray(report.rows)) throw new Error('Report unavailable');
      return report.rows.map(row => {
        const count = Number(row.record_count);
        if (row.record_count == null || !Number.isFinite(count)) throw new Error('Missing count');
        const field = spec.dimensions[0]!.field;
        return { label: String(row[dataset === 'invoices' ? 'occurred_at_month' : field] ?? 'Unspecified'), count };
      });
    },
  });
  if (!canRun) return (
    <section aria-label="Analytics workspace" className="space-y-3">
      <h1 className="text-2xl font-semibold">Analytics</h1>
      <p>Your role can view existing dashboards. Ask your administrator for analytics export access to run custom reports.</p>
      <Link className="inline-block text-primary underline" href="/analytics/dashboards">View dashboards</Link>
    </section>
  );
  const max = Math.max(1, ...(query.data ?? []).map(row => row.count));
  const subject = DATASETS.find(d => d.value === dataset)?.label;
  const dimension = ({ invoices: 'issue month', tickets: 'priority', deals: 'stage', commissions: 'latest event',
    quotes: 'latest event', leads: 'source' } as Partial<Record<Dataset, string>>)[dataset];
  return (
    <section className="space-y-4 border-b border-outline-variant pb-5" aria-label="Analytics workspace">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="me-auto text-2xl font-semibold">Analytics</h1>
        <Link className="text-sm text-primary underline" href="/dashboard">My dashboard</Link>
        <Link className="rounded-md border border-outline-variant px-3 py-2 text-sm text-primary" href="/analytics/dashboards">Dashboard builder</Link>
        <Link className="rounded-md bg-primary px-3 py-2 text-sm text-on-primary" href="/analytics/reports/builder">Report builder</Link>
      </header>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Quick charts">
        {DATASETS.filter(d => STARTER_TEMPLATES.some(t => t.dataset === d.value)).map(d => (
          <button type="button" key={d.value} aria-pressed={dataset === d.value}
            className="rounded px-3 py-2 text-sm hover:bg-surface-container-low aria-pressed:bg-primary-container aria-pressed:font-semibold"
            onClick={() => select(d.value)}>{d.label}</button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">{subject} by {dimension} <small className="font-normal text-on-surface-variant">{dataset === 'invoices' ? 'Latest 10 months with data' : 'Top 10 by count'}</small></h2>
        {template && <Link className="text-sm text-primary underline" href={'/analytics/reports/builder?template=' + template.id}>Customize report</Link>}
      </div>
      {accessDenied(query.error) ? <p role="alert">Choose another dataset or ask your workspace administrator for access to {subject}.</p> : query.isError ? <p role="alert">Chart unavailable. Check access to {subject}. <button type="button" className="underline" onClick={() => void query.refetch()}>Retry</button></p>
        : query.isPending ? <p role="status">Loading chart…</p>
          : !query.data.length ? <p role="status">No records returned for {subject}.</p>
            : <ul className="space-y-2 text-sm">
              {query.data.map((row, index) => <li key={index} className="grid grid-cols-[minmax(5rem,28%)_1fr_auto] items-center gap-3">
                <span className="break-words">{row.label}</span>
                <span aria-hidden className="h-3 rounded-sm bg-surface-container"><span className="block h-full rounded-sm bg-primary" style={{ width: (100 * row.count / max) + '%' }} /></span>
                <span className="tabular-nums">{row.count.toLocaleString()}</span>
              </li>)}
            </ul>}
      <nav aria-label="Build from a dataset" className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
        <strong>Start a report</strong>
        {DATASETS.map(d => <Link key={d.value} className="text-primary underline" href={'/analytics/reports/builder?dataset=' + d.value}>{d.label}</Link>)}
      </nav>
    </section>
  );
}
