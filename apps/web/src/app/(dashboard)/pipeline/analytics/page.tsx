'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useAuthStore } from '@/stores/auth.store';
import dynamic from 'next/dynamic';
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BarChart3, Gauge, Hourglass, Target } from 'lucide-react';
import { EmptyState } from '@/components/dashboard/EmptyState';
import { StatCard } from '@/components/dashboard/StatCard';
import { useWorkspaceDealAccess } from '@/hooks/use-analytics';
import { AnalyticsReadModelSection } from './analytics-readmodel';

const PipelineFunnelChart = dynamic(
  () => import('./charts').then((m) => m.PipelineFunnelChart),
  { ssr: false }
);
const DealFlowChart = dynamic(
  () => import('./charts').then((m) => m.DealFlowChart),
  { ssr: false }
);

export default function PipelineAnalyticsPage() {
  const uiLabel = useWorkspaceLabel();
  const access = useWorkspaceDealAccess();
  const summary = access === 'allowed' ? <AnalyticsReadModelSection />
    : access === 'unavailable' ? <p role="alert">{uiLabel("Unable to verify company-wide reporting access. Try again later.")}</p>
    : access === 'restricted' ? <p role="status">{uiLabel("This view is limited to your accessible deals. Company-wide totals require additional access.")}</p>
    : null;
  const viewer = useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions]));
  const { data: reportData, isLoading, error } = useQuery({
    queryKey: ['reports', 'pipeline', viewer],
    queryFn: async () => {
      const res = await fetch('/api/reports/pipeline');
      if (!res.ok) throw new Error('Pipeline analytics not yet available');
      return res.json();
    },
    retry: false,
  });

  const payload = useMemo(() => reportData?.data ?? reportData ?? null, [reportData]);
  const funnel = useMemo(() => payload?.funnel ?? [], [payload]);
  const dealFlow = useMemo(() => payload?.dealFlow ?? [], [payload]);
  const stageDays = useMemo(() => payload?.stageDays ?? [], [payload]);
  const cohort = useMemo(() => payload?.cohort ?? [], [payload]);
  const stats = useMemo(() => payload?.stats ?? {}, [payload]);

  const avgPipelineDays = useMemo(() => {
    if (typeof stats.avgPipelineDays === 'number' && Number.isFinite(stats.avgPipelineDays)) {
      return Math.round(stats.avgPipelineDays);
    }
    if (stageDays.length === 0) return 0;
    return Math.round(stageDays.reduce((sum: number, s: any) => sum + Number(s.days ?? 0), 0));
  }, [stageDays, stats.avgPipelineDays]);

  if (isLoading) {
    return (
      <div className="space-y-6">
        <header>
          <h1 className="text-2xl font-semibold text-on-surface">{uiLabel("Pipeline Analytics")}</h1>
          <p className="text-sm text-on-surface-variant">
            {uiLabel("Deep visibility into conversions, velocity, and forecast confidence.")}
          </p>
        </header>
        <div className="py-12 text-center text-on-surface-variant">{uiLabel("Loading analytics...")}</div>
      </div>
    );
  }

  if (error || funnel.length === 0) {
    return (
      <div className="space-y-6">
        <header>
          <h1 className="text-2xl font-semibold text-on-surface">{uiLabel("Pipeline Analytics")}</h1>
          <p className="text-sm text-on-surface-variant">
            {uiLabel("Deep visibility into conversions, velocity, and forecast confidence.")}
          </p>
        </header>
        {summary}
        <EmptyState
          icon={<BarChart3 className="h-5 w-5" />}
          title={uiLabel(error ? "Unable to load the pipeline" : "No pipeline activity to display")}
          description={uiLabel(error ? "Check your access or try again later." : "No stage data was returned for the deals you can view.")}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold text-on-surface">{uiLabel("Pipeline Analytics")}</h1>
        <p className="text-sm text-on-surface-variant">
          {uiLabel("Deep visibility into conversions, velocity, and forecast confidence.")}
        </p>
      </header>

      {summary}

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold text-on-surface">{uiLabel("Funnel visualization")}</h2>
        <div className="h-72">
          <PipelineFunnelChart data={funnel} />
        </div>
        <div className="grid gap-2 text-xs text-on-surface-variant md:grid-cols-5">
          {funnel.map((row: any) => (
            <p key={row.stage}>
              {row.stage}: {row.deals} {uiLabel("deals ·")} {row.nativeValues ? Object.entries(row.nativeValues).map(([code, amount]) =>
                new Intl.NumberFormat(undefined, { style:'currency', currency:code, currencyDisplay:'code' }).format(Number(amount))
              ).join(' · ') || '—' : '—'} · {row.conversion}%
            </p>
          ))}
        </div>
      </section>

      <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label={uiLabel("Average days in pipeline")}
          value={avgPipelineDays}
          delta={typeof stats.avgPipelineDaysDelta === 'number' ? stats.avgPipelineDaysDelta : undefined}
          icon={<Hourglass className="h-5 w-5" />}
          iconBg="bg-warning-container text-warning"
        />
        <StatCard
          label={uiLabel("Avg days per stage")}
          value={
            stageDays.length > 0
              ? Math.round(stageDays.reduce((s: number, r: any) => s + Number(r.days ?? 0), 0) / stageDays.length)
              : 0
          }
          delta={typeof stats.avgStageDaysDelta === 'number' ? stats.avgStageDaysDelta : undefined}
          icon={<Gauge className="h-5 w-5" />}
          iconBg="bg-primary-container text-primary"
        />
        <StatCard
          label={uiLabel("Deals stalled >14 days")}
          value={stats.stalled ?? 0}
          delta={typeof stats.stalledDelta === 'number' ? stats.stalledDelta : undefined}
          icon={<AlertTriangle className="h-5 w-5" />}
          iconBg="bg-error-container text-error"
        />
        <StatCard
          label={uiLabel("Projected close this month")}
          value={stats.projectedClose ?? 0}
          format="currency"
          delta={typeof stats.projectedCloseDelta === 'number' ? stats.projectedCloseDelta : undefined}
          icon={<Target className="h-5 w-5" />}
          iconBg="bg-success-container text-success"
        />
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold text-on-surface">{uiLabel("Deal flow over time")}</h2>
        <div className="h-72">
          <DealFlowChart data={dealFlow} />
        </div>
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold text-on-surface">{uiLabel("Cohort table")}</h2>
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="text-start text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-2 py-2">{uiLabel("Month created")}</th>
                <th className="px-2 py-2">{uiLabel("Qualification")}</th>
                <th className="px-2 py-2">{uiLabel("Proposal")}</th>
                <th className="px-2 py-2">{uiLabel("Negotiation")}</th>
                <th className="px-2 py-2">{uiLabel("Commit")}</th>
              </tr>
            </thead>
            <tbody>
              {cohort.map((row: any) => (
                <tr key={row.month} className="border-t border-outline-variant">
                  <td className="px-2 py-2 font-medium">{row.month}</td>
                  <td className="px-2 py-2">{row.qualification}</td>
                  <td className="px-2 py-2">{row.proposal}</td>
                  <td className="px-2 py-2">{row.negotiation}</td>
                  <td className={`px-2 py-2 ${row.commit <= 1 ? 'font-semibold text-error' : ''}`}>
                    {row.commit}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
