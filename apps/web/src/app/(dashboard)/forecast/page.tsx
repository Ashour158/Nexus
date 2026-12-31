'use client';

import { useEffect, useMemo, useState } from 'react';
import { useConfirm } from '@/hooks/use-confirm';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ReportingIntegrity } from '@/components/ReportingIntegrity';
import { useAuthStore } from '@/stores/auth.store';
import { forecastPeriod } from '@/lib/forecast-period';
import { notify } from '@/lib/toast';
import { PipelineInspection } from './pipeline-inspection';
import { AnalyticsForecastSection } from './analytics-forecast';
import { ForecastHierarchySection } from './forecast-hierarchy';
import { BadgeCheck, CircleDollarSign, Gauge, Trophy } from 'lucide-react';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMTableShell,
} from '@/components/ui/crm';


interface ForecastStage {
  stageId: string;
  stageName: string;
  probability: number;
  dealCount: number;
  totalAmount: number;
  weightedAmount: number;
}

function periodOptions(now: Date) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const quarter = (delta: number) => {
    const start = new Date(Date.UTC(year, Math.floor(month / 3) * 3 + 3 * delta, 1));
    return start.getUTCFullYear() + '-Q' + (Math.floor(start.getUTCMonth() / 3) + 1);
  };
  return [forecastPeriod('this_quarter', now), forecastPeriod('next_quarter', now),
    forecastPeriod('this_month', now), forecastPeriod('this_year', now),
    ...[-1, -2, -3, -4].map(quarter)];
}

interface ForecastSummary {
  own: { commitTotal: number; bestCaseTotal: number; pipelineTotal: number };
  baseCurrency?: string | null;
  fxAsOf?: string | null;
  fxEvidence?: Record<string, { rate: string; source: string | null; effectiveFrom: string | null; effectiveTo: string | null }>;
  unresolved?: Record<string, number>;
  pipeline: number;
  weighted: number;
  committed: number;
  closed: number;
  stages: ForecastStage[];
  omitted?: number;
  unscheduled?: { openDealCount: number; pipeline: number; weighted: number };
}

type TeamRepRow = {
  repId: string;
  repName: string;
  repCommit: number | null;
  adjustmentDelta: number;
  finalForecast: number | null;
  overrideNote: string | null;
  adjustedBy: string | null;
  adjustedAt: string | null;
  override: number | null;
  attainment: number | null;
  reason?: string | null;
  submitted: boolean;
};

type TeamSummaryPayload = {
  accuracyUnavailable?: string | null;
  accuracy?: {
    wonAtFrozenRates?: number | null; won: number; sellerAbsoluteError: number; managerAbsoluteError: number; excluded: number;
    sellerWape: number | null; managerWape: number | null;
    asOf: string; fxAsOf: string; wonSince: string;
    rows: { repId: string; won: number; sellerDelta: number; managerDelta: number }[];
  } | null;
  baseCurrency: string | null;
  frozenAt?: string | null;
  reps: TeamRepRow[];
  degradedReasons?: string[];
  coverageCheck: { expected: number; missing: { repId: string; repName: string; gaps: string[]; key: string }[] };
  freezeExceptions?: { key: string; reason: string; actorId: string }[];
  totals: { repTotal: number; managerTotal: number };
};

interface ForecastSubmissionEntry {
  id: string;
  weekOf: string;
  commit: number;
  bestCase: number;
  pipeline: number;
  notes: string | null;
  submittedAt: string;
}

export default function ForecastPage() {
  const allowed = useAuthStore(s => s.hasPermission('deals:read'));
  const actor = useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions]));
  if (!allowed) return (
    <section className="space-y-2 p-6">
      <h1 className="text-xl font-semibold">Sales forecast</h1>
      <p role="alert">Ask your workspace administrator for deal access to view the sales forecast.</p>
    </section>
  );
  return <AuthorizedForecastPage key={actor} />;
}

function AuthorizedForecastPage() {
  // The HttpOnly session survives reloads even when the in-memory token is empty.
  const accessToken = useAuthStore(s=>s.accessToken);
  const tenantId = useAuthStore((s) => s.tenantId);
  const userId = useAuthStore((s) => s.userId);
  const [data, setData] = useState<ForecastSummary | null>(null);
  const [teamData, setTeamData] = useState<TeamSummaryPayload | null>(null);
  const [forecastError, setForecastError] = useState<string | null>(null);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [teamLoading, setTeamLoading] = useState(false);
  const canReadAll = useAuthStore(s => s.hasPermission('reports:read:all') && s.hasPermission('deals:read:all'));
  const canRead = useAuthStore(s => s.hasPermission('reports:read:team') && s.hasPermission('deals:read:team'));
  const { confirm, ConfirmDialog } = useConfirm();
  const canFreeze = useAuthStore(s => s.hasPermission('settings:update') && s.hasPermission('reports:read:all')
    && s.hasPermission('deals:read:all') && s.hasPermission('users:read'));
  const canReadSettings = useAuthStore(s => s.hasPermission('settings:read'));
  const canManage = useAuthStore(s => s.hasPermission('deals:assign'));
  const [periods] = useState(() => periodOptions(new Date()));
  const [period, setPeriod] = useState(periods[0]);
  useEffect(()=>{
    const requested=new URLSearchParams(window.location.search).get('period');
    if(requested && periods.includes(requested))setPeriod(requested);
  },[periods]);
  const locked = periods.indexOf(period) >= 4 || Boolean(teamData?.frozenAt);
  const missing = Object.entries(data?.unresolved ?? {});
  const canReconcile = useAuthStore(s => s.hasPermission('settings:update'));
  const cache = useQueryClient();
  const reconciliation = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/analytics/admin/rebuild', {
        method: 'POST',
        headers: { ...authHeaders, 'x-confirm-reconciliation': 'deals' },
      });
      if (res.status === 403) throw new Error('Workspace settings permission is required.');
      if (res.status === 401) throw new Error('Your session expired. Sign in again.');
      if (!res.ok && res.status !== 409) throw new Error('Could not verify the pipeline. Check service availability and try again.');
      const { data, success } = await res.json();
      if (!data) throw new Error('No reconciliation results returned.');
      return { matched: res.ok && success === true, summary:
        [data.open + ' open', data.closed + ' closed', data.rebuilt + ' refreshed',
          data.mismatches + ' differences', data.orphaned + ' without a CRM record'].join(' · ') };
    },
    onSuccess: () => {
      setRevision(value => value + 1);
      void cache.invalidateQueries({ queryKey: ['analytics'] });
    },
  });
  const [revision, setRevision] = useState(0);
  const [submissions, setSubmissions] = useState<ForecastSubmissionEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [submitCommit, setSubmitCommit] = useState('');
  const [submitBestCase, setSubmitBestCase] = useState('');
  const [submitPipeline, setSubmitPipeline] = useState('');
  const [submitNotes, setSubmitNotes] = useState('');

  const authHeaders = useMemo(() => {
    const h: Record<string, string> = {};
    if (accessToken) h.Authorization = 'Bearer ' + accessToken;
    if (tenantId) h['x-tenant-id'] = tenantId;
    return h;
  }, [tenantId, accessToken]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setData(null);
    setSubmissions([]);
    setSubmitCommit('');
    setSubmitBestCase('');
    setSubmitPipeline('');
    setSubmitNotes('');
    setForecastError(null);
    fetch(`/api/crm/forecast?period=${period}`, { headers: authHeaders, cache: 'no-store' })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) {
          const message =
            typeof body?.error?.message === 'string'
              ? body.error.message
              : `Forecast request failed (${r.status})`;
          throw new Error(message);
        }
        return body;
      })
      .then((d) => {
        // The /api/crm/forecast proxy wraps the payload in { success, data };
        // fall back to the raw body if an unwrapped shape is ever returned.
        const payload = d?.data ?? d;
        if (!payload || typeof payload !== 'object') {
          throw new Error('Forecast response was malformed');
        }
        if (!cancelled) setData(payload as ForecastSummary);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setData(null);
        setForecastError(error instanceof Error ? error.message : 'Unable to load forecast');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [period, authHeaders, revision]);

  useEffect(() => {
    if (!userId || !canRead) {
      setTeamData(null);
      setTeamError(null);
      return;
    }
    const controller = new AbortController();
    setTeamData(null);
    setTeamLoading(true);
    setTeamError(null);
    const qs = new URLSearchParams({ periodKey: period }).toString();
    fetch(`/api/planning/forecast-overrides/team-summary?${qs}`, { headers: authHeaders, signal: controller.signal })
      .then(async (r) => {
        const j = (await r.json()) as {
          success?: boolean;
          data?: TeamSummaryPayload;
          error?: string;
        };
        if (controller.signal.aborted) return;
        if (!r.ok || j.success === false || !Array.isArray(j.data?.reps)) {
          setTeamError(typeof j.error === 'string' ? j.error : 'Could not load team summary');
          setTeamData(null);
          return;
        }
        setTeamData(j.data ?? null);
      })
      .catch(() => { if (!controller.signal.aborted) setTeamError('Could not load team summary'); })
      .finally(() => { if (!controller.signal.aborted) setTeamLoading(false); });
    return () => controller.abort();
  }, [period, userId, authHeaders, canRead, revision]);

  const fmt = (n: number | null | undefined, currency = data?.baseCurrency) =>
    !currency || n == null || !Number.isFinite(Number(n)) ? 'Unavailable' : new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
    }).format(Number(n));

  // The upstream payload is only partially trusted: `/api/crm/forecast` can
  // return a 200 whose body lacks `stages` (e.g. a degraded/short-circuited
  // response). `data.stages.map(...)` then threw
  // "Cannot read properties of undefined (reading 'map')" and took the whole
  // page down. Normalise to arrays here and render an explicit empty state.
  const stages: ForecastStage[] = Array.isArray(data?.stages) ? data!.stages : [];
  const stagesMissing = Boolean(data) && !Array.isArray(data?.stages);
  const reps: TeamRepRow[] = Array.isArray(teamData?.reps) ? teamData!.reps : [];
  const teamTotals = teamData?.totals ?? { repTotal: 0, managerTotal: 0 };

  const [exceptions, setExceptions] = useState<Record<string, string>>({});
  const gaps = teamData?.coverageCheck?.missing ?? [];
  const needsReview = !teamData?.coverageCheck?.expected || gaps.some(item => !exceptions[item.key]?.trim()) ||
    Boolean(teamData?.degradedReasons?.length);
  const freezeMutation = useMutation({
    mutationFn: async (key: string) => {
      const response = await fetch('/api/planning/forecasts/freeze', {
        method: 'POST', body: JSON.stringify({ period: key, exceptions: gaps.map(({ key }) => ({ key, reason: exceptions[key] })) }), headers: { ...authHeaders, 'Content-Type': 'application/json' },
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(typeof result.error === 'string' ? result.error : 'Could not freeze forecast.');
    },
    onSuccess: () => notify.success('Forecast frozen.'),
    onError: error => notify.error(error.message),
    onSettled: () => setRevision(v => v + 1),
  });

  const overrideMutation = useMutation({
    mutationFn: async ({ repId, value, note }: { repId: string; value: number | null; note: string }) => {
      const res = await fetch('/api/planning/forecast-overrides', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ repId, periodKey: period, managerOverride: value, note }),
      });
      if (!res.ok) throw new Error('Failed to save override');
    },
    onSuccess: () => {
      setRevision(n => n + 1);
      notify.success('Override saved');
    },
    onError: () => notify.error('Failed to save override'),
  });

  useEffect(() => {
    if (!userId) {
      setSubmissions([]);
      setHistoryError(null);
      return;
    }
    let cancelled = false;
    setHistoryLoading(true);
    setHistoryError(null);
    fetch(`/api/forecast/history?period=${encodeURIComponent(period)}`, { headers: authHeaders, cache: 'no-store' })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(typeof body?.error === 'string' ? body.error : 'Could not load submission history');
        return Array.isArray(body) ? (body as ForecastSubmissionEntry[]) : [];
      })
      .then((rows) => {
        if (!cancelled) setSubmissions(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) setHistoryError(err instanceof Error ? err.message : 'Could not load submission history');
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [period, userId, authHeaders]);

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (!data?.own || !data.baseCurrency || missing.length || locked) throw new Error('An open period and complete exchange rates are required');
      const commitAmount = submitCommit.trim() ? Number(submitCommit) : Number(data?.own?.commitTotal ?? 0);
      const bestCaseAmount = submitBestCase.trim() ? Number(submitBestCase) : Number(data?.own?.bestCaseTotal ?? 0);
      const pipelineAmount = submitPipeline.trim() ? Number(submitPipeline) : Number(data?.own?.pipelineTotal ?? 0);
      const res = await fetch('/api/forecast/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          weekOf: period,
          commitAmount,
          bestCaseAmount,
          pipelineAmount,
          notes: submitNotes.trim() || null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof body?.error === 'string' ? body.error : 'Failed to submit forecast');
      return body as ForecastSubmissionEntry;
    },
    onSuccess: (created) => {
      setSubmissions([created]);
      setRevision(n => n + 1);
      setSubmitNotes('');
      notify.success('Forecast submitted and recorded in audit history');
    },
    onError: (err: unknown) => {
      notify.error(err instanceof Error ? err.message : 'Failed to submit forecast');
    },
  });

  return (
    <CRMModuleShell>
      <ReportingIntegrity />
      {ConfirmDialog}
      <CRMPageHeader
        icon={Gauge}
        title="Sales Forecast"
        description={data?.baseCurrency ? 'Base currency ' + data.baseCurrency + ' · Rates checked ' + (data.fxAsOf?.slice(0, 10) ?? 'unavailable') : 'Base currency unavailable'}
        actions={<select
          aria-label="Forecast period"
          value={period}
          disabled={submitMutation.isPending || overrideMutation.isPending || freezeMutation.isPending}
          onChange={(e) => { setExceptions({}); setPeriod(e.target.value); }}
          className="rounded-lg border border-outline-variant px-3 py-2 text-sm"
        >
          {periods.map(key => <option key={key} value={key}>{key}</option>)}
        </select>}
        metrics={data ? (
          <CRMMetricGrid>
            <CRMMetricCard icon={CircleDollarSign} label="Pipeline" value={fmt(data.pipeline)} tone="slate" />
            <CRMMetricCard icon={Gauge} label="Weighted" value={fmt(data.weighted)} tone="blue" />
            <CRMMetricCard icon={BadgeCheck} label="Committed" value={fmt(data.committed)} tone="orange" />
            <CRMMetricCard icon={Trophy} label="Won deal value" value={fmt(data.closed)} tone="emerald" />
          </CRMMetricGrid>
        ) : undefined}
      />

      {data?.baseCurrency && data.fxEvidence && Object.keys(data.fxEvidence).length > 0 && (
        <details className="mb-4 text-sm">
          <summary className="cursor-pointer text-primary">Exchange rates used in this forecast</summary>
          <ul className="mt-2 space-y-1">
            {Object.entries(data.fxEvidence).map(([currency, fx]) => (
              <li key={currency}>
                <bdi>1 {currency} = {fx.rate} {data.baseCurrency}</bdi>
                {' · '}{fx.source || 'Source unspecified'}
                {' · '}{fx.effectiveFrom ? 'Effective from ' + fx.effectiveFrom.slice(0, 10) : 'Start date unavailable'}
                {fx.effectiveTo && ' until ' + fx.effectiveTo.slice(0, 10)}
              </li>
            ))}
          </ul>
        </details>
      )}
      {tenantId && userId && <PipelineInspection key={tenantId + '/' + userId} tenant={tenantId} user={userId} />}
      {data && (!data.baseCurrency || missing.length > 0) && (
        <p role="alert" className="mb-4 rounded-lg border border-warning px-4 py-3 text-sm">
          {!data.baseCurrency ? 'Confirm a base currency before forecasting.' : 'Some currencies cannot be converted.'}
          {' '}{canReadSettings ? <a className="underline" href="/settings/currencies">Review base currency and rates</a>
            : 'Ask your finance administrator to confirm the base currency and exchange rates.'}
          {' '}<button className="underline" disabled={loading} onClick={() => setRevision(r=>r+1)}>Refresh forecast</button>
          {' '}Reload this forecast after setup to recalculate existing deals.
        </p>
      )}
      {canRead && teamData && !teamLoading && !reps.some(rep => rep.repId !== userId) && (
        <p role="status" className="mb-4 rounded-lg border border-outline-variant p-3 text-sm">
          No other contributors in your reporting scope for this period. Check team assignments and active quotas.
          {' '}<a href="/org-chart" className="underline">Review reporting lines</a>
        </p>
      )}
      {loading ? (
        <div className="mb-6 grid grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-xl bg-surface-container-high" />
          ))}
        </div>
      ) : !data ? (
        <CRMErrorState title={forecastError ?? 'Unable to load forecast'} />
      ) : (
        <>
          {(Boolean(data.unscheduled?.openDealCount) || Boolean(data.omitted)) && (
            <aside className="mb-4 flex flex-wrap gap-x-6 gap-y-1 rounded-lg border border-outline-variant px-4 py-3 text-sm" aria-label="Outside this forecast">
              <strong>Outside this forecast</strong>
              {data.unscheduled && data.unscheduled.openDealCount > 0 && (
                <span>Unscheduled · {data.unscheduled.openDealCount} deals · {fmt(data.unscheduled.pipeline)}</span>
              )}
              {Boolean(data.omitted) && <span>Omitted this period · {fmt(data.omitted)}</span>}
            </aside>
          )}
          {stages.length === 0 ? (
            <CRMEmptyState
              icon={Gauge}
              title={stagesMissing ? 'Stage breakdown unavailable' : 'No stages in this period'}
              description={
                stagesMissing
                  ? 'The forecast service returned a response without a stage breakdown. Totals above may be incomplete.'
                  : 'No open deals fall inside the selected period.'
              }
            />
          ) : (
          <CRMTableShell>
            <table className="w-full text-sm">
              <thead className="border-b border-outline-variant bg-surface-container-low">
                <tr>
                  <th className="px-4 py-3 text-start font-medium text-on-surface-variant">Stage</th>
                  <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Probability</th>
                  <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Deals</th>
                  <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Pipeline</th>
                  <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Weighted</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {stages.map((s) => (
                  <tr key={s.stageId} className="hover:bg-surface-container-low">
                    <td className="px-4 py-3 font-medium text-on-surface">{s.stageName}</td>
                    <td className="px-4 py-3 text-end text-on-surface-variant">{s.probability}%</td>
                    <td className="px-4 py-3 text-end text-on-surface">{s.dealCount}</td>
                    <td className="px-4 py-3 text-end text-on-surface">{fmt(s.totalAmount)}</td>
                    <td className="px-4 py-3 text-end font-semibold text-primary">
                      {fmt(s.weightedAmount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CRMTableShell>
          )}
        </>
      )}

      {missing.length > 0 && <p role="alert" className="mt-3 text-sm text-warning">
        Excluded until exchange rates are available {missing.map(([code, count]) => count + ' ' + code).join(', ')}. Refresh after correcting rates.
      </p>}

      {!canRead ? null : !userId ? (
        <p className="mt-8 text-sm text-on-surface-variant">Sign in to view team rollup and manager overrides.</p>
      ) : (
        <CRMCard
          className="mt-10"
          title="Team rollup & overrides"
          description="Live category totals become locked when submitted. Manager overrides preserve the original commit."
        >

          {teamLoading ? (
            <div className="mt-4 h-32 animate-pulse rounded-xl bg-surface-container-high" />
          ) : teamError ? (
            <p className="mt-4 text-sm text-warning">{teamError}</p>
          ) : teamData ? (
            <>
              <section className="mt-4 space-y-2 text-sm" aria-label="Forecast coverage">
                <h3 className="font-medium">Submission and quota check</h3>
                {teamData.coverageCheck ? <p>{teamData.coverageCheck.expected} expected · {gaps.length} with missing data · Includes quota holders, submitters and owners with sales figures.</p>
                  : <p role="alert">Coverage unavailable. Refresh before freezing.</p>}
                {teamData.degradedReasons?.length ? <p role="alert">{teamData.degradedReasons.join(' · ')}</p> : null}
                {gaps.map(item => {
                  const saved = teamData.freezeExceptions?.find(entry => entry.key === item.key);
                  return <div key={item.key} className="flex flex-wrap items-center gap-2">
                    <span>{item.repName} · Missing {item.gaps.join(' and ')}</span>
                    {saved && <span>Exception by {saved.actorId} · {saved.reason}</span>}
                    {canFreeze && !teamData.frozenAt && <input aria-label={'Exception for ' + item.repName + ' ' + item.repId}
                      placeholder="Reason for exception" className="rounded border border-outline-variant px-2 py-1"
                      maxLength={500} required value={exceptions[item.key] ?? ''} disabled={freezeMutation.isPending}
                      onChange={e => setExceptions({ ...exceptions, [item.key]: e.target.value })} />}
                  </div>;
                })}
              </section>
              {canFreeze && !teamData.frozenAt && <button type="button" className="mt-2 text-sm text-primary"
                disabled={needsReview || freezeMutation.isPending || overrideMutation.isPending || submitMutation.isPending || !teamData.baseCurrency}
                onClick={async () => {
                  if (await confirm({ title: 'Freeze ' + period + '?', confirmLabel: 'Freeze period',
                    message: 'This permanently locks submissions, overrides and targets for everyone in this period. Reports will use the captured hierarchy, rates and amounts.' })) freezeMutation.mutate(period);
                }}>Freeze period</button>}
              {teamData.accuracy ? <details className="mt-4 rounded-md border border-outline-variant p-3">
                <summary className="cursor-pointer font-medium">Forecast error against booked wins since freeze</summary>
                <p className="mt-2">Current deal ownership and rates as of {new Date(teamData.accuracy.fxAsOf).toLocaleString()}.
                  {' '}Compared {teamData.accuracy.rows.length} submissions. Excluded {teamData.accuracy.excluded} sellers.</p>
                <p>{teamData.accuracy.wonAtFrozenRates == null
                  ? 'Frozen-rate comparison unavailable. Original booking amounts or captured rates are missing.'
                  : <>Won at frozen rates {fmt(teamData.accuracy.wonAtFrozenRates, teamData.baseCurrency)}
                    {' '}· At current rates {fmt(teamData.accuracy.won, teamData.baseCurrency)}.
                    {' '}Frozen rates apply to currency subtotals rounded per seller. Current rates apply per deal.</>}</p>
                <p>Absolute error as a share of booked wins · Seller {teamData.accuracy.sellerWape == null ? '—' : teamData.accuracy.sellerWape + '%'}
                  {' '}· After overrides {teamData.accuracy.managerWape == null ? '—' : teamData.accuracy.managerWape + '%'}</p>
                <p>Positive differences indicate an overestimate. Percentages require positive total bookings.</p>
                <ul className="mt-2 divide-y divide-outline-variant">
                  {teamData.accuracy.rows.map(r => <li className="py-2" key={r.repId}>
                    <strong>{teamData.reps.find(rep => rep.repId === r.repId)?.repName}</strong>
                    {' '}· Won {fmt(r.won, teamData.baseCurrency)} · Seller difference {fmt(r.sellerDelta, teamData.baseCurrency)}
                    {' '}· After overrides {fmt(r.managerDelta, teamData.baseCurrency)}
                  </li>)}
                </ul>
              </details> : teamData.accuracyUnavailable &&
                <p className="mt-2 text-sm" role="status">Forecast comparison · {teamData.accuracyUnavailable}</p>}
              {teamData.frozenAt && <p>Team forecast frozen {new Date(teamData.frozenAt).toLocaleString()}. The CRM overview shows current deals.</p>}
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
                  <p className="text-xs text-on-surface-variant">Seller submissions and live estimates</p>
                  <p className="text-lg font-semibold text-on-surface">{fmt(teamTotals.repTotal, teamData.baseCurrency)}</p>
                </div>
                <div className="rounded-lg border border-primary/40 bg-primary-container p-4">
                  <p className="text-xs text-primary">Sum (after overrides)</p>
                  <p className="text-lg font-semibold text-on-primary-container">{fmt(teamTotals.managerTotal, teamData.baseCurrency)}</p>
                </div>
              </div>

              <CRMTableShell className="mt-4">
                <table className="w-full text-sm">
                  <thead className="border-b border-outline-variant bg-surface-container-low">
                    <tr>
                      <th className="px-4 py-3 text-start font-medium text-on-surface-variant">Rep</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Seller commit</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Adjustment</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Final forecast</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Manager override</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">% Attainment</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reps.map((rep) => (
                      <tr key={period + rep.repId} className="border-t border-outline-variant hover:bg-surface-container-low">
                        <td className="px-4 py-3 font-medium text-on-surface">{rep.repName} · {rep.submitted ? 'Submitted' : 'Live'}{rep.reason && <p className="text-xs text-warning">{rep.reason}</p>}</td>
                        <td className="px-4 py-3 text-end text-on-surface"> {rep.submitted ? fmt(rep.repCommit, teamData.baseCurrency) : 'Not submitted'}</td>
                        <td className="px-4 py-3 text-end">{rep.override == null ? '—' :
                          (rep.adjustmentDelta > 0 ? '+' : '') + fmt(rep.adjustmentDelta, teamData.baseCurrency)}</td>
                        <td className="px-4 py-3 text-end">{fmt(rep.finalForecast, teamData.baseCurrency)}
                          {!rep.submitted && <p className="text-xs">Live estimate</p>}</td>
                        <td className="px-4 py-3 text-end">
                          {rep.adjustedBy && <p className="max-w-64 break-words text-xs">{rep.adjustedBy} · {rep.adjustedAt ? new Date(rep.adjustedAt).toLocaleString() : 'Time unavailable'} · {rep.overrideNote}</p>}
                          {canManage && !locked && rep.submitted && rep.repId !== userId && <form
                            key={period + ':' + rep.repId + ':' + rep.override}
                            className="mt-1 flex flex-wrap justify-end gap-2"
                            onSubmit={e => {
                              e.preventDefault();
                              const fields = new FormData(e.currentTarget);
                              const note = String(fields.get('note') ?? '').trim();
                              const raw = String(fields.get('amount') ?? '');
                              const value = raw === '' ? null : Number(raw);
                              if (!note) return notify.error('Give a reason for the adjustment.');
                              if (value === null && rep.override == null) return notify.error('Enter the final forecast amount.');
                              overrideMutation.mutate({ repId: rep.repId, value, note });
                            }}>
                            <input type="number" name="amount" aria-label={'Override for ' + rep.repName}
                              min={0} step="0.01" defaultValue={rep.override ?? ''} required={rep.override == null}
                              placeholder="Final amount" className="w-32 rounded border border-outline-variant px-2 py-1 text-end" />
                            <input name="note" aria-label={'Reason for ' + rep.repName} placeholder="Reason" required maxLength={500}
                              className="w-40 rounded border border-outline-variant px-2 py-1" />
                            <button type="submit" className="text-primary disabled:opacity-50"
                              disabled={!teamData.baseCurrency || missing.length > 0 || overrideMutation.isPending || freezeMutation.isPending}>Save override</button>
                            {rep.override != null && <p className="text-xs">Clear the amount and save with a reason to reset.</p>}
                          </form>}
                        </td>
                        <td className={`px-4 py-3 text-end font-medium ${rep.attainment == null ? 'text-on-surface-variant' : rep.attainment >= 100 ? 'text-success' : rep.attainment >= 70 ? 'text-warning' : 'text-error'}`}>
                          {rep.attainment != null && Number.isFinite(Number(rep.attainment))
                            ? `${Number(rep.attainment).toFixed(1)}%`
                            : 'Unavailable'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CRMTableShell>
            </>
          ) : null}
        </CRMCard>
      )}

      {canRead && <ForecastHierarchySection key={period} period={period} revision={revision} />}

      {userId ? (
        <CRMCard
          className="mt-10"
          title="Submit forecast & audit history"
          description="One locked submission per period. Blank amounts use your own forecast categories. Notes are optional."
        >
          <form
            className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              submitMutation.mutate();
            }}
          >
            <label className="text-xs text-on-surface-variant">
              Commit ({data?.baseCurrency})
              <input
                type="number"
                min={0}
                step="any"
                value={submitCommit}
                onChange={(e) => setSubmitCommit(e.target.value)}
                placeholder={String(Math.round(data?.own?.commitTotal ?? 0))}
                className="mt-1 w-full rounded border border-outline-variant bg-surface px-2.5 py-1.5 text-sm text-on-surface"
              />
            </label>
            <label className="text-xs text-on-surface-variant">
              Best case ({data?.baseCurrency})
              <input
                type="number"
                min={0}
                step="any"
                value={submitBestCase}
                onChange={(e) => setSubmitBestCase(e.target.value)}
                placeholder={String(Math.round(data?.own?.bestCaseTotal ?? 0))}
                className="mt-1 w-full rounded border border-outline-variant bg-surface px-2.5 py-1.5 text-sm text-on-surface"
              />
            </label>
            <label className="text-xs text-on-surface-variant">
              Pipeline ({data?.baseCurrency})
              <input
                type="number"
                min={0}
                step="any"
                value={submitPipeline}
                onChange={(e) => setSubmitPipeline(e.target.value)}
                placeholder={String(Math.round(data?.own?.pipelineTotal ?? 0))}
                className="mt-1 w-full rounded border border-outline-variant bg-surface px-2.5 py-1.5 text-sm text-on-surface"
              />
            </label>
            <label className="text-xs text-on-surface-variant">
              Commentary
              <input
                type="text"
                value={submitNotes}
                onChange={(e) => setSubmitNotes(e.target.value)}
                placeholder="Key upside / risk notes"
                className="mt-1 w-full rounded border border-outline-variant bg-surface px-2.5 py-1.5 text-sm text-on-surface"
              />
            </label>
            <div className="sm:col-span-4 flex justify-end">
              <button
                type="submit"
                disabled={submitMutation.isPending || loading || historyLoading || Boolean(historyError) || !data?.own || !data.baseCurrency || missing.length > 0 || locked || submissions.length > 0}
                className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {locked || submissions.length ? 'Forecast locked' : submitMutation.isPending ? 'Submitting…' : 'Submit Forecast'}
              </button>
            </div>
          </form>

          {historyLoading ? (
            <div className="mt-4 h-24 animate-pulse rounded-xl bg-surface-container-high" />
          ) : historyError ? (
            <p className="mt-4 text-sm text-warning">{historyError}</p>
          ) : submissions.length === 0 ? (
            <p className="mt-4 text-sm text-on-surface-variant">No forecast submissions recorded for this period yet.</p>
          ) : (
            <CRMTableShell className="mt-4">
              <table className="w-full text-sm">
                <thead className="border-b border-outline-variant bg-surface-container-low">
                  <tr>
                    <th className="px-4 py-2.5 text-start font-medium text-on-surface-variant">Period</th>
                    <th className="px-4 py-2.5 text-end font-medium text-on-surface-variant">Commit</th>
                    <th className="px-4 py-2.5 text-end font-medium text-on-surface-variant">Best Case</th>
                    <th className="px-4 py-2.5 text-end font-medium text-on-surface-variant">Pipeline</th>
                    <th className="px-4 py-2.5 text-start font-medium text-on-surface-variant">Notes</th>
                    <th className="px-4 py-2.5 text-end font-medium text-on-surface-variant">Submitted</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {submissions.map((s) => (
                    <tr key={s.id} className="hover:bg-surface-container-low">
                      <td className="px-4 py-2.5 font-medium text-on-surface">{s.weekOf}</td>
                      <td className="px-4 py-2.5 text-end text-on-surface">{fmt(s.commit)}</td>
                      <td className="px-4 py-2.5 text-end text-on-surface">{fmt(s.bestCase)}</td>
                      <td className="px-4 py-2.5 text-end text-on-surface">{fmt(s.pipeline)}</td>
                      <td className="px-4 py-2.5 text-on-surface-variant">{s.notes ?? '—'}</td>
                      <td className="px-4 py-2.5 text-end text-xs text-on-surface-variant">
                        {s.submittedAt ? new Date(s.submittedAt).toLocaleString() : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CRMTableShell>
          )}
        </CRMCard>
      ) : null}

      {canReadAll && <AnalyticsForecastSection />}
      {canReadAll && canReconcile && (
        <section aria-label="Pipeline reconciliation" className="rounded-xl border border-outline-variant p-4 text-sm">
          <h2 className="font-semibold">Missing deals in the workspace pipeline?</h2>
          <p className="my-2 text-on-surface-variant">
            Refresh analytics from CRM and compare the open and closed deals in this workspace.
            Deal records and frozen forecasts stay unchanged.
          </p>
          <button type="button" className="font-medium text-primary underline disabled:opacity-60"
            disabled={reconciliation.isPending} onClick={async () => {
              if (await confirm({ title: 'Reconcile workspace pipeline?', confirmLabel: 'Refresh and compare',
                message: 'This updates analytics for everyone in your workspace. Review any differences before using the totals.' })) {
                reconciliation.mutate();
              }
            }}>
            {reconciliation.isPending ? 'Reconciling…' : 'Reconcile pipeline'}
          </button>
          {reconciliation.data && <p className="mt-2" role={reconciliation.data.matched ? 'status' : 'alert'}>
            {reconciliation.data.matched ? 'Pipeline matches CRM. ' : 'Review differences before relying on these totals. '}
            {reconciliation.data.summary}
          </p>}
          {reconciliation.isError && <p className="mt-2" role="alert">{reconciliation.error.message}</p>}
        </section>
      )}
    </CRMModuleShell>
  );
}
