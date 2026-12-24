'use client';

import { useUsers } from '@/hooks/use-users';
import { memberLabel } from '@/lib/member-label';
import { AnalyticsExplorer } from './analytics-explorer';
import { useMemo, useState, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Filter,
  HelpCircle,
  MoreVertical,
  RefreshCw,
  Search,
  Share2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import {
  CRMErrorState,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';
import { summarizeSales } from '@/lib/sales-report';
import { formatCurrency, formatDate } from '@/lib/format';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';

type DealStatus = 'CLOSED WON' | 'IN PROGRESS' | 'PENDING APPROVAL' | 'CLOSED LOST';

interface PerformanceRow {
  id: string;
  date: string;
  customer: string;
  customerSubtitle: string;
  ownerName: string;
  dealValue: number | null;
  currency: string;
  ownerId: string;
  probability?: number;
  status: DealStatus;
}

interface TerritoryRow {
  name: string;
  value: number;
  delta: number;
}

interface EventRow {
  id: string;
  actor: string;
  action: string;
  timestamp: string;
}

interface PerformanceReport {
  source?: string; asOf?: string;
  wonAmount: number | null;
  pipelineValue: number | null;
  weightedPipeline: number | null;
  winRatePct: number;
  openDeals: number | null;
  avgWonDealSize?: number | null;
  kpis?: {
    revenueDelta?: number;
    conversionDelta?: number;
    activeDealsDelta?: number;
    avgDealSizeDelta?: number;
    revenueSparkline?: number[];
    conversionSparkline?: number[];
    activeDealsSparkline?: number[];
    avgDealSizeSparkline?: number[];
  };
  performance: PerformanceRow[];
  territory: TerritoryRow[];
  events: EventRow[];
}

const STATUS_STYLES: Record<DealStatus, string> = {
  'CLOSED WON': 'bg-success-container text-success',
  'IN PROGRESS': 'bg-primary-container text-primary',
  'PENDING APPROVAL': 'bg-warning-container text-warning',
  'CLOSED LOST': 'bg-error-container text-error',
};

const avatarTones = [
  'bg-primary-container text-primary',
  'bg-tertiary-container text-tertiary',
  'bg-warning-container text-warning',
  'bg-primary-container text-primary',
  'bg-error-container text-error',
];

export default function AnalyticsPage(): ReactElement {
  const canAnalyze = useAuthStore(s => s.hasPermission('analytics:read'));
  const canReadDeals = useAuthStore(s => s.hasPermission('deals:read'));
  if (!canAnalyze && !canReadDeals) return <p role="alert">Your role cannot view analytics.</p>;
  return (
    <div className="space-y-6">
      {canAnalyze && <AnalyticsExplorer />}
      {canReadDeals && <SalesPerformance />}
    </div>
  );
}

function SalesPerformance(): ReactElement {
  const [dateRange, setDateRange] = useState('all');
  const directory = useUsers({limit: 100});
  const [user, setUser] = useState('all');
  const [status, setStatus] = useState('all');
  const [showFilters, setShowFilters] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState('');
  const { data, isLoading, error, refetch, isFetching } = useQuery<PerformanceReport>({
    queryKey: ['analytics', 'stitch-performance', useAuthStore((state) => state.tenantId), useAuthStore(state => state.userId), useAuthStore(state => state.permissions)],
    queryFn: async ({signal}) => {
      const { accessToken, tenantId } = useAuthStore.getState();
      const res = await fetch('/api/reports/performance', {signal, cache:'no-store', headers: {
        ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}),
        ...(tenantId ? { 'x-tenant-id': tenantId } : {}),
      } });
      if (res.status === 403) throw new Error('Access denied');
      if (!res.ok) throw new Error('Analytics data is not available');
      const body = await res.json();
      if (!Array.isArray(body?.performance)) throw Error('Incomplete performance report');
      return body;
    },
    retry: false,
  });

  const rows = useMemo(() => {
    const sellers = new Map((directory.data?.data ?? []).map(member => [member.id, memberLabel(member)]));
    const source = (data?.performance ?? []).map(row => ({ ...row, ownerName:
      sellers.get(row.ownerId) ?? (row.ownerName && row.ownerName !== row.ownerId ? row.ownerName : 'Unavailable') }));
    const q = search.trim().toLowerCase();
    const since = Date.now() - Number(dateRange) * 86_400_000;
    return source.filter((row) => {
      if (dateRange !== 'all' && !(Date.parse(row.date) >= since)) return false;
      if (status !== 'all' && status !== row.status) return false;
      if (user !== 'all' && user !== row.ownerId) return false;
      if (!q) return true;
      return (
        row.customer.toLowerCase().includes(q) ||
        row.customerSubtitle.toLowerCase().includes(q) ||
        row.ownerName.toLowerCase().includes(q) ||
        row.status.toLowerCase().includes(q)
      );
    });
  }, [directory.data, data?.performance, search, dateRange, user, status]);

  const totals = summarizeSales(rows);
  const price = (key: 'won' | 'open' | 'weighted') => totals.map(group => formatCurrency(group[key], group.currency)).join(' · ') || '—';
  const won = rows.filter(r => r.status === 'CLOSED WON').length;
  const decided = rows.filter(r => r.status === 'CLOSED WON' || r.status === 'CLOSED LOST').length;
  const included = totals.reduce((sum,group) => sum+group.count,0);
  const weightUnknown = rows.some(row => row.status === 'IN PROGRESS' && row.probability == null);
  const basis = [data?.source ?? 'Sales', dateRange === 'all' ? 'All dates' : dateRange + ' days',
    data?.asOf ? new Date(data.asOf).toLocaleString() : 'Time unavailable'].join(' · ');
  const amounts = basis + ' · ' + included + '/' + rows.length + ' rows · Native amounts, 0 FX exclusions' +
    (included !== rows.length ? ' · Missing amount or currency' : !rows.length ? ' · No rows' : '');
  const pages = Math.max(1, Math.ceil(rows.length / 10));
  const current = Math.min(page, pages);
  const previous = () => setPage(current - 1);
  const next = () => setPage(current + 1);
  async function share() {
    try {
      await navigator.clipboard.writeText(location.href);
      setNotice('Report link copied. Table filters are private.');
    } catch {
      setNotice('Clipboard unavailable. Copy the report URL from your address bar.');
    }
  }
  function exportRows() {
    const csv = [['Date', 'Customer', 'Details', 'Owner', 'Value', 'Currency', 'Status'],
      ...rows.map((r) => [r.date, r.customer, r.customerSubtitle, r.ownerName, r.dealValue, r.currency, r.status])]
      .map((fields) => fields.map((field) => {
        const raw = String(field ?? '');
        const safe = typeof field === 'string' && /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
        return '"' + safe.replaceAll('"', '""') + '"';
      }).join(',')).join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
    link.download = 'filtered-transactions.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  const maxTerritory = Math.max(...(data?.territory ?? []).map((row) => row.value), 1);

  if (isLoading) {
    return <div className="rounded-xl border border-outline-variant bg-surface p-10 text-center text-sm text-on-surface-variant">Loading analytics...</div>;
  }

  if (error?.message === 'Access denied') return <p role="alert">Ask your workspace administrator for sales reporting access.</p>;
  if (error || !data) {
    return (
      <CRMErrorState
        title="Sales performance is not available."
        description="Check your access to sales reporting or try again later."
      />
    );
  }

  return (
    <CRMModuleShell>
      <CRMPageHeader
        eyebrow="Analytics"
        icon={TrendingUp}
        title="Detailed Performance Log"
        description={`Showing ${rows.length.toLocaleString()} transactions across ${(data.territory ?? []).length} territories`}
        actions={
          <>
            <button onClick={share} className="inline-flex items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 py-2 text-sm font-semibold text-on-surface transition hover:bg-surface-container-low">
              <Share2 className="h-4 w-4" />
              Share
            </button>
            <button onClick={exportRows} disabled={!rows.length} title="Export filtered transactions" className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary transition hover:bg-primary/90">
              Export
            </button>
          </>
        }
        metrics={
          // SparkMetric, not CRMMetricCard: these four tiles carry trend
          // sparklines and CRMMetricCard has no sparkline slot. Swapping them
          // for the generic primitive silently dropped the trend data, which is
          // most of the value of an analytics KPI row — consistency is not worth
          // deleting information. This is exactly the "leave it bespoke rather
          // than force a bad fit" case.
          <CRMMetricGrid>
            <SparkMetric basis={amounts} label="Won Revenue" value={price('won')} tone="blue" sparkline={data.kpis?.revenueSparkline ?? []} />
            <SparkMetric basis={basis + ' · ' + decided + '/' + rows.length + ' decided · 0 FX exclusions'} label="Win Rate" value={decided ? (100*won/decided).toFixed(1)+'%' : 'No decisions'} tone="emerald" sparkline={data.kpis?.conversionSparkline ?? []} />
            <SparkMetric basis={amounts} label="Open Pipeline" value={price('open')} tone="amber" sparkline={data.kpis?.activeDealsSparkline ?? []} />
            <SparkMetric basis={amounts + (weightUnknown ? ' · Missing probability' : '')} label="Weighted Pipeline" value={weightUnknown ? 'Unavailable' : price('weighted')} tone="indigo" sparkline={data.kpis?.avgDealSizeSparkline ?? []} />
          </CRMMetricGrid>
        }
      />
      {notice && <p role="status">{notice}</p>}
      <CRMToolbar>
        <div className="flex flex-wrap items-end gap-3">
          <SelectControl label="Close date" value={dateRange}
            onChange={(v) => { setDateRange(v); setPage(1); }}
            options={[[ 'all', 'All dates' ], ['30', 'Last 30 Days'], ['90', 'Last 90 Days']]} />
          <SelectControl label="Owner" value={user} onChange={(v) => { setUser(v); setPage(1); }} options={[
            ['all', 'All owners'],
            ...Array.from(new Map(data.performance?.map(row => {
              const member = directory.data?.data?.find(item => item.id === row.ownerId);
              return [row.ownerId, member ? memberLabel(member) :
                row.ownerName && row.ownerName !== row.ownerId ? row.ownerName : 'Unavailable'] as [string,string];
            }))),
          ]} />
          {showFilters && <SelectControl label="Status" value={status}
            onChange={(v) => { setStatus(v); setPage(1); }} options={[
              ['all', 'All statuses'], ...Object.keys(STATUS_STYLES).map((v) => [v, v] as [string, string]),
            ]} />}
        </div>

        <div className="flex items-center gap-2">
          <button className="rounded-lg border border-outline-variant bg-surface p-2 text-on-surface-variant transition hover:border-primary/40 hover:text-primary" title="More filters" aria-expanded={showFilters} onClick={() => {
            if (showFilters) { setStatus('all'); setPage(1); }
            setShowFilters(!showFilters);
          }}>
            <Filter className="h-5 w-5" />
          </button>
          <button
            className="rounded-lg border border-outline-variant bg-surface p-2 text-on-surface-variant transition hover:border-primary/40 hover:text-primary"
            title="Refresh"
            onClick={() => void refetch()}
          >
            <RefreshCw className={cn('h-5 w-5', isFetching && 'animate-spin')} />
          </button>
        </div>
      </CRMToolbar>

      <CRMTableShell>
        {/* The title/description that used to live here now sits in
            CRMPageHeader above; keeping both rendered the same heading and the
            same transaction count twice on the page. Only the table's own
            controls remain. */}
        <div className="flex flex-col gap-4 border-b border-outline-variant p-6 lg:flex-row lg:items-center lg:justify-end">
          <div className="flex flex-wrap items-center gap-3">
            <label className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
              <input
                value={search}
                aria-label="Search performance" onChange={(event) => { setSearch(event.target.value); setPage(1); }}
                className="h-10 w-full rounded-lg border border-outline-variant bg-surface-container-high pl-9 pr-3 text-sm outline-none focus:border-primary/40 focus:bg-surface focus:ring-2 focus:ring-primary/30 sm:w-64"
                placeholder="Search performance..."
              />
            </label>
            <span className="text-xs font-semibold text-on-surface-variant">Rows per page: 10</span>
            <div className="flex rounded-lg border border-outline-variant">
              <button className="border-r border-outline-variant p-2 hover:bg-surface-container-low" title="Previous" onClick={previous} disabled={current === 1}>
                <ChevronLeft className="h-4 w-4 text-on-surface-variant" />
              </button>
              <button className="p-2 hover:bg-surface-container-low" title="Next" onClick={next} disabled={current === pages}>
                <ChevronRight className="h-4 w-4 text-on-surface-variant" />
              </button>
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] border-collapse text-left">
            <thead>
              <tr className="bg-surface-container-low/80">
                <TableHead>Date</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Owner</TableHead>
                <TableHead>Deal Value</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {rows.slice((current - 1) * 10, current * 10).map((row, index) => (
                <tr key={row.id} className="transition-colors hover:bg-surface-container-low/80">
                  <td className="p-4 text-sm font-medium text-on-surface-variant">{formatDate(row.date)}</td>
                  <td className="p-4">
                    <div className="flex items-center gap-3">
                      <div className={cn('flex h-8 w-8 items-center justify-center rounded text-xs font-bold', avatarTones[index % avatarTones.length])}>
                        {initials(row.customer)}
                      </div>
                      <div>
                        <p className="text-sm font-bold text-on-surface">{row.customer}</p>
                        <p className="text-xs text-on-surface-variant">{row.customerSubtitle}</p>
                      </div>
                    </div>
                  </td>
                  <td className="p-4">
                    <div className="flex items-center gap-2">
                      <div className="flex h-6 w-6 items-center justify-center rounded-full bg-inverse-surface text-[10px] font-bold text-inverse-on-surface">
                        {initials(row.ownerName)}
                      </div>
                      <span className="text-sm text-on-surface-variant">{row.ownerName}</span>
                    </div>
                  </td>
                  <td className="p-4 text-sm font-bold text-on-surface">{row.currency && row.dealValue != null ? formatCurrency(row.dealValue, row.currency) : '—'}</td>
                  <td className="p-4">
                    <span className={cn('rounded px-2 py-1 text-[10px] font-bold uppercase tracking-tight', STATUS_STYLES[row.status])}>
                      {row.status}
                    </span>
                  </td>
                  <td className="p-4 text-right">
                    <Link href={'/deals/' + encodeURIComponent(row.id)} title="View deal" aria-label={'View deal ' + row.customer}>
                      <MoreVertical className="h-5 w-5" />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex flex-col gap-3 border-t border-outline-variant bg-surface-container-low p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs font-medium text-on-surface-variant">Page {current} of {pages}</p>
          <div className="flex items-center gap-2">
            <button className="rounded border border-outline-variant bg-surface px-3 py-1 text-xs font-bold text-on-surface-variant disabled:opacity-50" onClick={previous} disabled={current === 1}>
              Previous
            </button>
            <button onClick={next} disabled={current === pages} className="rounded border border-outline-variant bg-surface px-3 py-1 text-xs font-bold text-on-surface-variant hover:bg-surface-container-low">
              Next
            </button>
          </div>
        </div>
      </CRMTableShell>

      <section className="grid grid-cols-1 gap-8 lg:grid-cols-3">
        <div className="rounded-xl border border-outline-variant bg-surface p-6 shadow-sm lg:col-span-2">
          <div className="mb-6 flex items-center justify-between">
            <h2 className="text-lg font-bold text-on-surface">Revenue by Territory</h2>
            <Link href="/territories" className="text-xs font-bold text-primary">View territories</Link>
          </div>
          <div className="space-y-5">
            {(data.territory ?? []).map((territory) => {
              const width = Math.max(8, Math.round((territory.value / maxTerritory) * 100));
              return (
                <div key={territory.name} className="space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="text-on-surface-variant">{territory.name}</span>
                    <span className="font-bold text-on-surface">
                      {formatCurrency(territory.value)}
                      <span className={cn('ml-1 text-xs font-normal', territory.delta >= 0 ? 'text-success' : 'text-error')}>
                        {territory.delta >= 0 ? <TrendingUp className="inline h-3 w-3" /> : <TrendingDown className="inline h-3 w-3" />} {Math.abs(territory.delta)}%
                      </span>
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-surface-container-high">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${width}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="relative overflow-hidden rounded-xl bg-inverse-surface p-6 text-inverse-on-surface shadow-lg">
          <HelpCircle className="absolute right-4 top-4 h-16 w-16 text-inverse-on-surface opacity-10" />
          <h2 className="mb-6 text-lg font-bold text-inverse-on-surface">Recent Events</h2>
          <div className="relative z-10 space-y-4">
            {(data.events ?? []).slice(0, 4).map((event, index) => (
              <div key={event.id} className={cn('flex gap-3 border-l-2 pl-4 py-1', index === 0 ? 'border-primary' : 'border-outline-variant')}>
                <div className={cn('w-14 text-[10px] font-bold uppercase', index === 0 ? 'text-primary' : 'text-on-surface-variant')}>
                  {index === 0 ? '2m ago' : event.timestamp}
                </div>
                <p className="flex-1 text-xs leading-5 text-outline">
                  <span className="font-bold text-inverse-on-surface">{event.actor}</span> {event.action}
                </p>
              </div>
            ))}
          </div>
          <Link href="/settings/audit" className="mt-6 block text-center w-full rounded-lg bg-surface-container-highest py-2 text-xs font-bold text-outline transition-colors hover:bg-surface-container-high">
            View Audit Log
          </Link>
        </div>
      </section>
    </CRMModuleShell>
  );
}

function SelectControl({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<[string, string]>;
}): ReactElement {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10px] font-bold uppercase tracking-wider text-on-surface-variant">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-[150px] rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm outline-none focus:border-primary"
      >
        {options.map(([optionValue, optionLabel]) => (
          <option key={optionValue} value={optionValue}>{optionLabel}</option>
        ))}
      </select>
    </label>
  );
}

function SparkMetric({
  basis,
  label,
  value,
  tone,
  sparkline,
}: {
  basis: string;
  label: string;
  value: string;
  tone: 'blue' | 'emerald' | 'amber' | 'indigo';
  sparkline: number[];
}): ReactElement {
  const colors = {
    blue: 'bg-primary-container from-primary/20 to-primary/40',
    emerald: 'bg-success-container from-success/20 to-success/40',
    amber: 'bg-warning-container from-warning/20 to-warning/40',
    indigo: 'bg-primary-container from-primary/20 to-primary/40',
  }[tone];
  const points = sparkline;
  const max = Math.max(...points, 1);
  const polygon = points
    .map((point, index) => `${Math.round((index / Math.max(points.length - 1, 1)) * 100)}% ${Math.round(100 - (point / max) * 85)}%`)
    .join(', ');

  return (
    <div className="flex min-h-32 flex-col justify-between rounded-xl border border-outline-variant bg-surface p-6 shadow-sm">
      <div>
        <p className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">{label}</p>
        <h3 className="mt-1 text-2xl font-bold text-on-surface">{value}</h3>
        <p className="mt-2 text-xs text-on-surface-variant">{basis}</p>
      </div>
      <div className={cn('relative h-8 w-full overflow-hidden rounded', colors.split(' ')[0])}>
        <div
          className={cn('absolute inset-0 bg-gradient-to-r', colors.split(' ').slice(1).join(' '))}
          style={{ clipPath: `polygon(${polygon}, 100% 100%, 0% 100%)` }}
        />
      </div>
    </div>
  );
}

function TableHead({ children, className }: { children: React.ReactNode; className?: string }): ReactElement {
  return (
    <th className={cn('border-b border-outline-variant p-4 text-xs font-semibold uppercase tracking-wider text-on-surface-variant', className)}>
      {children}
    </th>
  );
}

function initials(value: string): string {
  const parts = value.split(/\s+/).filter(Boolean);
  return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? parts[0]?.[1] ?? ''}`.toUpperCase() || 'NX';
}
