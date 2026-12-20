'use client';

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { AlertTriangle, BarChart3, CalendarClock, TrendingDown } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { EmptyState } from '@/components/dashboard/EmptyState';
import { StatCard } from '@/components/dashboard/StatCard';

function heatClass(value: number) {
  if (value >= 9) return 'bg-error-container text-on-error-container font-semibold';
  if (value >= 6) return 'bg-warning-container text-on-warning-container';
  return 'bg-success-container text-success';
}

export default function ManagerDashboardPage() {
  const roles = useAuthStore((s) => s.roles);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const isAdmin = useAuthStore((s) => s.isAdmin);
  const router = useRouter();

  const { data: reportData, isLoading, error } = useQuery({
    queryKey: ['reports', 'manager'],
    queryFn: async () => {
      const res = await fetch('/api/reports/manager');
      if (!res.ok) throw new Error('Reports data not yet available');
      return res.json();
    },
    retry: false,
  });

  const payload = useMemo(() => reportData?.data ?? reportData ?? null, [reportData]);
  const forecastRows = useMemo(
    () => (Array.isArray(payload?.forecast) ? payload.forecast : []),
    [payload]
  );
  const coaching = useMemo(
    () =>
      Array.isArray(payload?.coaching)
        ? payload.coaching
        : Array.isArray(payload?.coachingOpportunities)
          ? payload.coachingOpportunities
          : [],
    [payload]
  );
  const heatmap = useMemo(
    () =>
      Array.isArray(payload?.heatmap)
        ? payload.heatmap
        : Array.isArray(payload?.pipelineRisk)
          ? payload.pipelineRisk
          : [],
    [payload]
  );

  const totals = useMemo(
    () =>
      forecastRows.reduce(
        (acc: any, row: any) => ({
          commit: acc.commit + Number(row.commit ?? 0),
          best: acc.best + Number(row.best ?? 0),
          pipeline: acc.pipeline + Number(row.pipeline ?? 0),
          weighted: acc.weighted + Number(row.weighted ?? 0),
          quota: acc.quota + Number(row.quota ?? 0),
        }),
        { commit: 0, best: 0, pipeline: 0, weighted: 0, quota: 0 }
      ),
    [forecastRows]
  );

  const allowed =
    roles.includes('manager') ||
    isAdmin() ||
    hasPermission('reports:read') ||
    (process.env.NODE_ENV === 'development' &&
      process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS !== 'false');
  if (!allowed) {
    router.replace('/');
    return <div className="p-4 text-sm text-on-surface-variant">Redirecting...</div>;
  }

  const totalQuota = payload?.totalQuota ?? totals.quota;
  const totalRevenue = payload?.totalRevenue ?? totals.weighted;

  const quotaRatio = (row: any) => {
    const q = Number(row.quota ?? 0);
    return q > 0 ? Number(row.weighted ?? 0) / q : 0;
  };
  const onTrack = forecastRows.filter((r: any) => quotaRatio(r) >= 0.75).length;
  const atRisk = forecastRows.filter((r: any) => {
    const ratio = quotaRatio(r);
    return ratio >= 0.25 && ratio < 0.75;
  }).length;
  const behind = forecastRows.filter((r: any) => quotaRatio(r) < 0.25).length;

  if (isLoading) {
    return (
      <main className="space-y-6">
        <header>
          <h1 className="text-2xl font-semibold text-on-surface">Manager Dashboard</h1>
          <p className="text-sm text-on-surface-variant">Team forecast, coaching insights, and risk concentration.</p>
        </header>
        <div className="py-12 text-center text-on-surface-variant">Loading reports...</div>
      </main>
    );
  }

  if (error || forecastRows.length === 0) {
    return (
      <main className="space-y-6">
        <header>
          <h1 className="text-2xl font-semibold text-on-surface">Manager Dashboard</h1>
          <p className="text-sm text-on-surface-variant">Team forecast, coaching insights, and risk concentration.</p>
        </header>
        <EmptyState
          icon={<BarChart3 className="h-5 w-5" />}
          title="Reports data not yet available"
          description="The reporting service is not configured or returned no data. Please check back later."
        />
      </main>
    );
  }

  return (
    <main className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold text-on-surface">Manager Dashboard</h1>
        <p className="text-sm text-on-surface-variant">Team forecast, coaching insights, and risk concentration.</p>
      </header>

      <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Team quota"
          value={totalQuota > 0 ? `${Math.round((totalRevenue / totalQuota) * 100)}%` : 'N/A'}
          delta={typeof payload?.quotaDelta === 'number' ? payload.quotaDelta : undefined}
          icon={<TrendingDown className="h-5 w-5" />}
          iconBg="bg-primary-container text-primary"
        />
        <StatCard
          label="Reps on track"
          value={onTrack}
          icon={<CalendarClock className="h-5 w-5" />}
          iconBg="bg-success-container text-success"
        />
        <StatCard
          label="Reps at risk"
          value={atRisk}
          icon={<AlertTriangle className="h-5 w-5" />}
          iconBg="bg-warning-container text-warning"
        />
        <StatCard
          label="Reps behind"
          value={behind}
          icon={<AlertTriangle className="h-5 w-5" />}
          iconBg="bg-error-container text-error"
        />
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold text-on-surface">Forecast summary</h2>
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="text-start text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-2 py-2">Rep</th>
                <th className="px-2 py-2">Commit</th>
                <th className="px-2 py-2">Best case</th>
                <th className="px-2 py-2">Pipeline</th>
                <th className="px-2 py-2">Weighted</th>
                <th className="px-2 py-2">Quota</th>
                <th className="px-2 py-2">Gap</th>
              </tr>
            </thead>
            <tbody>
              {forecastRows.map((row: any, idx: number) => {
                const ratio = quotaRatio(row);
                const color =
                  ratio >= 1 ? 'text-success' : ratio >= 0.75 ? 'text-warning' : 'text-error';
                const commit = Number(row.commit ?? 0);
                const best = Number(row.best ?? 0);
                const pipeline = Number(row.pipeline ?? 0);
                const weighted = Number(row.weighted ?? 0);
                const quota = Number(row.quota ?? 0);
                return (
                  <tr key={row.rep ?? `row-${idx}`} className="border-t border-outline-variant">
                    <td className="px-2 py-2 font-medium">{row.rep ?? 'Team'}</td>
                    <td className="px-2 py-2">${commit.toLocaleString()}</td>
                    <td className="px-2 py-2">${best.toLocaleString()}</td>
                    <td className="px-2 py-2">${pipeline.toLocaleString()}</td>
                    <td className="px-2 py-2">${weighted.toLocaleString()}</td>
                    <td className="px-2 py-2">${quota.toLocaleString()}</td>
                    <td className={`px-2 py-2 font-semibold ${color}`}>
                      ${(quota - weighted).toLocaleString()}
                    </td>
                  </tr>
                );
              })}
              <tr className="border-t border-outline-variant bg-surface-container-low font-semibold">
                <td className="px-2 py-2">Totals</td>
                <td className="px-2 py-2">${totals.commit.toLocaleString()}</td>
                <td className="px-2 py-2">${totals.best.toLocaleString()}</td>
                <td className="px-2 py-2">${totals.pipeline.toLocaleString()}</td>
                <td className="px-2 py-2">${totals.weighted.toLocaleString()}</td>
                <td className="px-2 py-2">${totals.quota.toLocaleString()}</td>
                <td className="px-2 py-2">${(totals.quota - totals.weighted).toLocaleString()}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold text-on-surface">Coaching opportunities</h2>
        {coaching.length === 0 ? (
          <p className="text-sm text-on-surface-variant">No active coaching alerts for this period.</p>
        ) : (
          <ul className="space-y-2">
            {coaching.map((signal: any) => (
              <li
                key={signal.rep + signal.metric}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-outline-variant p-3"
              >
                <div>
                  <p className="text-sm font-semibold text-on-surface">{signal.rep}</p>
                  <p className="text-xs text-on-surface-variant">
                    {signal.metric} · {signal.deviation}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    router.push(
                      `/tasks?subject=${encodeURIComponent(`1:1 Coaching — ${signal.rep}: ${signal.metric}`)}`
                    )
                  }
                  className="rounded border border-primary/40 px-3 py-1.5 text-xs font-semibold text-primary hover:bg-primary-container"
                >
                  Schedule 1:1
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold text-on-surface">Pipeline risk heatmap</h2>
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="text-start text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-2 py-2">Stage</th>
                <th className="px-2 py-2">$0–$10k</th>
                <th className="px-2 py-2">$10k–$50k</th>
                <th className="px-2 py-2">$50k+</th>
              </tr>
            </thead>
            <tbody>
              {heatmap.map((row: any) => (
                <tr key={row.stage} className="border-t border-outline-variant">
                  <td className="px-2 py-2 font-medium">{row.stage}</td>
                  <td className="px-2 py-2">
                    <span className={`rounded px-2 py-1 ${heatClass(row.small)}`}>{row.small}</span>
                  </td>
                  <td className="px-2 py-2">
                    <span className={`rounded px-2 py-1 ${heatClass(row.medium)}`}>{row.medium}</span>
                  </td>
                  <td className="px-2 py-2">
                    <span className={`rounded px-2 py-1 ${heatClass(row.large)}`}>{row.large}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
