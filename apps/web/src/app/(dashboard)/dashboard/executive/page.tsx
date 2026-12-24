'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import Link from 'next/link';
import { useState, useMemo, type ComponentType, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Legend,
} from 'recharts';
import {
  ArrowDownRight,
  ArrowUpRight,
  Briefcase,
  DollarSign,
  Gauge,
  Plus,
  Sparkles,
  Trophy,
} from 'lucide-react';

import { EventFeed } from '@/components/ui/event-feed';
import { DataTable } from '@/components/ui/data-table';
import { Skeleton, StatCardSkeleton, TableSkeleton } from '@/components/ui/skeleton';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { useBaseCurrency } from '@/hooks/use-base-currency';
import { useAuthStore } from '@/stores/auth.store';
import { cn } from '@/lib/cn';
import { formatCurrency } from '@/lib/format';
import type { FeedEvent } from '@/components/ui/event-feed';
import { useDeals } from '@/hooks/use-deals';
import { useActivities } from '@/hooks/use-activities';
import { useUsers } from '@/hooks/use-users';
import { OnboardingChecklist } from '@/components/onboarding/onboarding-checklist';

interface DashboardStats {
  pipeline: number;
  totalRevenue?: number;
  dealsOpen: number;
  dealsWon?: number;
  dealsWonThisMonth: number;
  revenueThisMonth: number;
  currency: string | null;
  currencies: string[];
  winRate: number;
  avgDealSize: number;
  monthlyTarget?: number | null;
  pipelineByStage: Array<{ name: string; value: number; count?: number }>;
  revenueByMonth: Array<{ month: string; revenue: number; target?: number }>;
  deltas?: {
    revenue: number;
    winRate: number;
    activeDeals: number;
    avgDealSize: number;
  };
  degraded?: boolean;
  degradedReasons?: string[];
}

interface StrategicWin {
  id: string;
  client: string;
  executiveLead: string;
  amount: number;
  region: string;
  vertical: string;
  impactScore: number;
}

type InsightTone = 'danger' | 'success' | 'primary';

interface Insight {
  id: string;
  dealId: string;
  tone: InsightTone;
  title: string;
  body: string;
}

const PIPELINE_COLORS = ['#4f46e5', '#4338ca', '#818cf8', '#a5b4fc'];

const INSIGHT_DOT: Record<InsightTone, string> = {
  danger: 'bg-error',
  success: 'bg-success',
  primary: 'bg-primary',
};

const DAY_MS = 86_400_000;

function timeAgo(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

/** Stat tile matching the Stitch bento dashboard: clickable drill-down, value, tonal icon chip, delta pill. */
function StatTile({
  label,
  value,
  delta,
  icon: Icon,
  chipClass,
  href,
}: {
  label: string;
  value: string;
  delta: number;
  icon: ComponentType<{ className?: string }>;
  chipClass: string;
  href: string;
}) {
  const uiLabel = useWorkspaceLabel();
  const positive = delta >= 0;
  const DeltaIcon = positive ? ArrowUpRight : ArrowDownRight;

  return (
    <Link
      href={href}
      className="glass-card block p-6 transition-shadow hover:shadow-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wider text-on-surface-variant">
            {label}
          </p>
          <h3 className="mt-1 truncate text-2xl font-bold text-on-surface">{value}</h3>
        </div>
        <div className={cn('shrink-0 rounded-lg p-2', chipClass)}>
          <Icon className="h-5 w-5" />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            'pill',
            positive
              ? 'bg-success-container text-on-success-container'
              : 'bg-error-container text-on-error-container'
          )}
        >
          <DeltaIcon className="h-3 w-3" />
          {Math.abs(delta).toFixed(1)}%
        </span>
        <span className="text-xs text-on-surface-variant">{uiLabel("vs last month")}</span>
      </div>
    </Link>
  );
}

/** Section card used by the chart / rail / table panels. */
function Panel({
  title,
  subtitle,
  action,
  className,
  children,
}: {
  title: string;
  subtitle?: string;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn('glass-card flex flex-col p-6', className)}>
      <div className="mb-5 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold text-on-surface">{title}</h3>
          {subtitle ? <p className="mt-0.5 text-xs text-on-surface-variant">{subtitle}</p> : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

export default function DashboardPage() {
  const canReadDeals = useAuthStore(s => s.hasPermission('deals:read'));
  return canReadDeals ? <SalesDashboard /> : <PermissionDenied />;
}

function SalesDashboard() {
  const canReadActivities = useAuthStore(s => s.hasPermission('activities:read'));
  const canCreateDeal = useAuthStore(s => s.hasPermission('deals:create'));
  const canManageSetup = useAuthStore(s => s.hasPermission('settings:update'));
  const uiLabel = useWorkspaceLabel();
  // Greet with a human-readable identity — never the opaque `userId` cuid.
  const displayName = useAuthStore((s) => s.displayName);
  const email = useAuthStore((s) => s.email);
  const [selected, setCurrency] = useState('');
  const base = useBaseCurrency();
  const currency = selected || base.data || '';
  const greetingName = displayName || email || 'there';

  const {
    data: stats,
    isLoading: statsLoading,
    isError: statsError,
    refetch: refetchStats,
  } = useQuery<DashboardStats>({
    queryKey: ['dashboard-stats', currency, email],
    enabled: !base.isLoading,
    queryFn: async () => {
      const r = await fetch('/api/dashboard/stats' + (currency ? '?currency=' + currency : ''));
      if (!r.ok) throw new Error('Failed to load dashboard');
      return r.json();
    },
    refetchInterval: 5 * 60 * 1000,
  });

  const {
    data: dealsResult,
    isLoading: dealsLoading,
    isError: dealsError,
  } = useDeals({ limit: 100 });

  const {
    data: activitiesResult,
    isLoading: activitiesLoading,
    isError: activitiesError,
  } = useActivities({ limit: 5 }, { enabled: canReadActivities });

  const { data: usersResult, isLoading: usersLoading } = useUsers({ limit: 500 });

  const unit = stats?.currency ?? currency;
  const allDeals = useMemo(() => (dealsResult?.data ?? []).filter(deal => deal.currency === unit && deal.amount != null), [dealsResult, unit]);
  const wonDeals = useMemo(() => allDeals.filter((d) => d.status === 'WON'), [allDeals]);
  const openDeals = useMemo(() => allDeals.filter((d) => d.status === 'OPEN'), [allDeals]);

  const users = useMemo(() => usersResult?.data ?? [], [usersResult]);
  const userMap = useMemo(
    () => new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()])),
    [users]
  );

  // KPIs sourced from server-side DB aggregates (/api/dashboard/stats -> /deals/executive-summary)
  // rather than truncated client-side `useDeals({ limit: 100 })` lists.
  const totalRevenue = stats?.totalRevenue ?? stats?.revenueThisMonth ?? 0;
  const winRate = stats?.winRate ?? 0;
  const avgDealSize = stats?.avgDealSize ?? 0;
  const activeDeals = stats?.dealsOpen ?? 0;

  const revenueDelta = stats?.deltas?.revenue ?? 0;
  const winRateDelta = stats?.deltas?.winRate ?? 0;
  const activeDealsDelta = stats?.deltas?.activeDeals ?? 0;
  const avgDealSizeDelta = stats?.deltas?.avgDealSize ?? 0;

  // Monthly revenue chart from server-side aggregates; target only rendered when a real quota exists.
  const hasRealTarget = typeof stats?.monthlyTarget === 'number' && stats.monthlyTarget > 0;
  const revenueData = useMemo(() => {
    const months = stats?.revenueByMonth ?? [];
    return months.map((m) => ({
      month: m.month,
      revenue: m.revenue,
      ...(hasRealTarget ? { target: stats!.monthlyTarget as number } : {}),
    }));
  }, [stats, hasRealTarget]);

  // Pipeline stage breakdown from server-side aggregates (never fabricated zero stages).
  const pipelineVelocityData = useMemo(() => {
    if (stats?.pipelineByStage?.length) {
      return stats.pipelineByStage.slice(0, 6);
    }
    return [];
  }, [stats]);

  /**
   * Copilot insights are DERIVED from live deal data (never fabricated): the
   * stalest open deal, the strongest MEDDICC score and the largest open
   * opportunity. Deduped by deal so one dominant deal can't fill every slot.
   */
  const insights = useMemo<Insight[]>(() => {
    if (openDeals.length === 0) return [];
    const candidates: Insight[] = [];

    const stalest = [...openDeals].sort(
      (a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime()
    )[0];
    const staleDays = Math.floor((Date.now() - new Date(stalest.updatedAt).getTime()) / DAY_MS);
    if (staleDays >= 7) {
      candidates.push({
        id: `stale-${stalest.id}`,
        dealId: stalest.id,
        tone: 'danger',
        title: `${stalest.name} may be at risk`,
        body: `No activity in ${staleDays} days. Consider sending a check-in.`,
      });
    }

    const strongest = [...openDeals].sort(
      (a, b) => (b.meddicicScore ?? 0) - (a.meddicicScore ?? 0)
    )[0];
    if ((strongest.meddicicScore ?? 0) > 0) {
      candidates.push({
        id: `score-${strongest.id}`,
        dealId: strongest.id,
        tone: 'success',
        title: 'High closing probability',
        body: `${strongest.name} scores ${strongest.meddicicScore}/100 on MEDDICC.`,
      });
    }

    const biggest = [...openDeals].sort(
      (a, b) => (parseFloat(b.amount) || 0) - (parseFloat(a.amount) || 0)
    )[0];
    candidates.push({
      id: `size-${biggest.id}`,
      dealId: biggest.id,
      tone: 'primary',
      title: 'Largest open opportunity',
      body: `${biggest.name} — ${formatCurrency(parseFloat(biggest.amount) || 0, unit)}`,
    });

    const seen = new Set<string>();
    return candidates.filter((i) => !seen.has(i.dealId) && seen.add(i.dealId)).slice(0, 3);
  }, [openDeals, unit]);

  // Strategic wins from real won deals
  const strategicWins = useMemo<StrategicWin[]>(() => {
    return wonDeals
      .sort((a, b) => (parseFloat(b.amount) || 0) - (parseFloat(a.amount) || 0))
      .slice(0, 5)
      .map((deal) => ({
        id: deal.id,
        client: deal.name,
        executiveLead: userMap.get(deal.ownerId) || deal.ownerId,
        amount: parseFloat(deal.amount) || 0,
        region: (deal.customFields?.region as string) || deal.tags[0] || 'Global',
        vertical: (deal.customFields?.vertical as string) || deal.tags[1] || 'Enterprise',
        impactScore: Math.min(5, Math.max(1, Math.round((deal.meddicicScore || 50) / 20))),
      }));
  }, [wonDeals, userMap]);

  // Recent events from real activities
  const recentEvents = useMemo<FeedEvent[]>(() => {
    const activities = activitiesResult?.data ?? [];
    return activities.map((activity) => {
      let type: FeedEvent['type'] = 'deal_moved';
      if (activity.type === 'EMAIL') type = 'email_sent';
      else if (activity.type === 'TASK' && activity.status === 'COMPLETED') type = 'task_completed';
      else if (activity.type === 'NOTE') type = 'contact_created';

      const actor = userMap.get(activity.ownerId) || activity.ownerId;
      const action = activity.subject || `${activity.type.toLowerCase().replace('_', ' ')} activity`;

      return {
        id: activity.id,
        type,
        actor,
        action,
        timestamp: timeAgo(activity.createdAt),
      };
    });
  }, [activitiesResult, userMap]);

  const hasError = statsError || dealsError || (canReadActivities && activitiesError);

  return (
    <div className="mx-auto max-w-[1280px] space-y-6 px-4 py-6 sm:px-6 lg:px-8">
      {canManageSetup && <OnboardingChecklist />}

      {hasError ? (
        <div className="rounded-xl border border-error/30 bg-error-container p-4 text-sm text-on-error-container">
          {uiLabel("Failed to load some dashboard data.")}{' '}
          <button onClick={() => void refetchStats()} className="font-semibold underline">
            {uiLabel("Retry")}
          </button>
        </div>
      ) : null}

      {/* Page header */}
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-on-surface sm:text-4xl">
            {uiLabel("Sales Overview")}
          </h1>
          <p className="mt-2 text-base text-on-surface-variant">
            {uiLabel("Welcome back,")} {greetingName} {uiLabel("— live pipeline & closed-won insights")}
          </p>
        </div>
        {stats?.currencies?.length ? (
          <label className="ml-auto flex items-center gap-2 text-sm">{uiLabel("Currency")}
            <select className="rounded border bg-surface p-2" value={unit} onChange={event => setCurrency(event.target.value)}>
              {stats.currencies.map(code => <option key={code}>{code}</option>)}
            </select>
          </label>
        ) : null}
        {canCreateDeal && <Link
          href="/deals/new"
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-on-primary shadow-sm shadow-primary/20 transition-opacity hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {uiLabel("New Deal")}
        </Link>}
      </div>

      {/* Bento grid */}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-12">
        {/* Stat tiles */}
        <div className="grid gap-6 sm:grid-cols-2 xl:grid-cols-4 md:col-span-12">
          {statsLoading ? (
            Array.from({ length: 4 }).map((_, i) => <StatCardSkeleton key={i} />)
          ) : statsError || !stats ? (
            <div className="glass-card col-span-full flex items-center justify-between border border-error/30 bg-error-container/40 p-6 text-sm text-on-error-container">
              <span>{uiLabel("Executive KPI summary is currently unavailable. No placeholder zeros are shown.")}</span>
              <button
                onClick={() => void refetchStats()}
                className="rounded-lg bg-error px-3 py-1.5 text-xs font-semibold text-on-error"
              >
                {uiLabel("Retry")}
              </button>
            </div>
          ) : (
            <>
              <StatTile
                label={uiLabel("Won deal value")}
                value={unit ? formatCurrency(totalRevenue, unit) : '—'}
                delta={revenueDelta}
                icon={DollarSign}
                chipClass="bg-success-container text-on-success-container"
                href="/deals?status=WON"
              />
              <StatTile
                label={uiLabel("Win Rate")}
                value={`${winRate.toFixed(1)}%`}
                delta={winRateDelta}
                icon={Trophy}
                chipClass="bg-primary-container text-on-primary-container"
                href="/analytics/win-loss"
              />
              <StatTile
                label={uiLabel("Active Deals")}
                value={activeDeals.toLocaleString()}
                delta={activeDealsDelta}
                icon={Briefcase}
                chipClass="bg-tertiary-container text-on-tertiary-container"
                href="/deals?status=OPEN"
              />
              <StatTile
                label={uiLabel("Avg Deal Size")}
                value={unit ? formatCurrency(avgDealSize, unit) : '—'}
                delta={avgDealSizeDelta}
                icon={Gauge}
                chipClass="bg-secondary-container text-on-secondary-container"
                href="/deals?status=WON"
              />
            </>
          )}
        </div>

        {/* Main chart */}
        <Panel
          title={uiLabel("Closed-won performance")}
          subtitle={
            hasRealTarget
              ? 'Monthly closed-won deal value vs active quota target (last 6 months)'
              : 'Monthly closed-won deal value (last 6 months — set an active quota in Planning to compare targets)'
          }
          className="min-h-[420px] md:col-span-8"
        >
          {statsLoading ? (
            <div className="flex h-72 items-center justify-center">
              <Skeleton className="h-64 w-full" />
            </div>
          ) : statsError || !stats ? (
            <div className="flex h-72 items-center justify-center text-sm text-error">
              {uiLabel("Closed-won chart unavailable — executive summary request failed.")}
            </div>
          ) : (
            <div className="h-72 flex-1">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={revenueData} barGap={4}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border-color)" />
                  <XAxis
                    dataKey="month"
                    tick={{ fontSize: 12, fill: 'var(--text-secondary)' }}
                    axisLine={{ stroke: 'var(--border-color)' }}
                  />
                  <YAxis
                    tickFormatter={(v: number) => `${unit} ${(v / 1000).toFixed(0)}k`}
                    tick={{ fontSize: 12, fill: 'var(--text-secondary)' }}
                    axisLine={{ stroke: 'var(--border-color)' }}
                  />
                  <Tooltip
                    formatter={(value: number) => unit ? formatCurrency(value, unit) : '—'}
                    contentStyle={{
                      backgroundColor: 'var(--surface)',
                      borderColor: 'var(--border-color)',
                      borderRadius: 8,
                      fontSize: 12,
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Bar dataKey="revenue" name="Actual" fill="#4f46e5" radius={[4, 4, 0, 0]} />
                  {hasRealTarget ? (
                    <Bar dataKey="target" name="Quota Target" fill="#c7d2fe" radius={[4, 4, 0, 0]} />
                  ) : null}
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>

        {/* Side rail */}
        <div className="flex flex-col gap-6 md:col-span-4">
          <section className="glass-card border-2 border-primary/30 p-6">
            <div className="mb-4 flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-primary" />
              <h3 className="text-lg font-semibold text-on-surface">{uiLabel("Copilot Insights")}</h3>
            </div>
            {dealsLoading ? (
              <div className="space-y-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <Skeleton key={i} className="h-12 w-full" />
                ))}
              </div>
            ) : insights.length === 0 ? (
              <p className="text-sm text-on-surface-variant">
                {uiLabel("No open deals yet — insights appear once your pipeline has activity.")}
              </p>
            ) : (
              <ul className="space-y-3">
                {insights.map((insight) => (
                  <li key={insight.id}>
                    <Link
                      href={`/deals/${insight.dealId}`}
                      className="flex items-start gap-3 rounded-lg p-2 transition-colors hover:bg-surface-container-high"
                    >
                      <span
                        className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', INSIGHT_DOT[insight.tone])}
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-on-surface">
                          {insight.title}
                        </span>
                        <span className="mt-1 block text-xs text-on-surface-variant">
                          {insight.body}
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {canReadActivities && <Panel
            title={uiLabel("Recent Activity")}
            className="flex-1"
            action={
              <Link href="/activities" className="text-xs font-semibold text-primary hover:underline">
                {uiLabel("View all")}
              </Link>
            }
          >
            {activitiesLoading || usersLoading ? (
              <div className="space-y-3">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="flex items-start gap-3">
                    <Skeleton className="h-7 w-7 rounded-full" />
                    <div className="flex-1 space-y-1">
                      <Skeleton className="h-4 w-3/4" />
                      <Skeleton className="h-3 w-1/4" />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <EventFeed events={recentEvents} />
            )}
          </Panel>}
        </div>

        {/* Strategic wins */}
        <Panel
          title={uiLabel("Top Strategic Wins")}
          subtitle="Top 5 closed-won deals this quarter"
          className="md:col-span-8"
        >
          {dealsLoading || usersLoading ? (
            <TableSkeleton rows={5} cols={6} />
          ) : (
            <DataTable
              data={strategicWins}
              keyExtractor={(row) => row.id}
              columns={[
                {
                  key: 'client',
                  header: 'Enterprise Client',
                  cell: (row) => <span className="font-medium text-on-surface">{row.client}</span>,
                },
                {
                  key: 'executiveLead',
                  header: 'Executive Lead',
                  cell: (row) => <span className="text-on-surface-variant">{row.executiveLead}</span>,
                },
                {
                  key: 'amount',
                  header: 'Amount',
                  align: 'right',
                  cell: (row) => (
                    <span className="font-semibold text-on-surface">{unit ? formatCurrency(row.amount, unit) : '—'}</span>
                  ),
                },
                {
                  key: 'region',
                  header: 'Region',
                  cell: (row) => <span className="text-on-surface-variant">{row.region}</span>,
                },
                {
                  key: 'vertical',
                  header: 'Vertical',
                  cell: (row) => <span className="text-on-surface-variant">{row.vertical}</span>,
                },
                {
                  key: 'impactScore',
                  header: 'Impact',
                  align: 'center',
                  cell: (row) => (
                    <div className="flex justify-center gap-0.5">
                      {Array.from({ length: 5 }).map((_, i) => (
                        <span
                          key={i}
                          className={i < row.impactScore ? 'text-warning' : 'text-outline-variant'}
                        >
                          ★
                        </span>
                      ))}
                    </div>
                  ),
                },
              ]}
            />
          )}
        </Panel>

        {/* Pipeline velocity */}
        <Panel
          title={uiLabel("Pipeline Velocity")}
          subtitle={`${activeDeals} active deals`}
          className="md:col-span-4"
        >
          {statsLoading || dealsLoading ? (
            <div className="flex h-72 items-center justify-center">
              <Skeleton className="h-64 w-full" />
            </div>
          ) : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={pipelineVelocityData}
                    cx="50%"
                    cy="50%"
                    innerRadius={60}
                    outerRadius={90}
                    paddingAngle={3}
                    dataKey="value"
                    nameKey="name"
                  >
                    {pipelineVelocityData.map((_, index) => (
                      <Cell key={`cell-${index}`} fill={PIPELINE_COLORS[index % PIPELINE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'var(--surface)',
                      borderColor: 'var(--border-color)',
                      borderRadius: 8,
                      fontSize: 12,
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
