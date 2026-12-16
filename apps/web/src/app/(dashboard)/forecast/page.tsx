'use client';

import { useEffect, useMemo, useState } from 'react';
import { forecastPeriod } from '@/lib/forecast-period';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';
import { AnalyticsForecastSection } from './analytics-forecast';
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

interface ForecastSummary {
  baseCurrency?: string;
  ratesIncomplete?: boolean;
  pipeline: number;
  weighted: number;
  committed: number;
  closed: number;
  stages: ForecastStage[];
}

type TeamRepRow = {
  repId: string;
  repName: string;
  weightedCommit: number;
  override: number | null;
  attainment: number | null;
};

type TeamSummaryPayload = {
  reps: TeamRepRow[];
  totals: { repTotal: number; managerTotal: number };
};

export default function ForecastPage() {
  const accessToken = useAuthStore((s) => s.accessToken);
  const tenantId = useAuthStore((s) => s.tenantId);
  const userId = useAuthStore((s) => s.userId);
  const [data, setData] = useState<ForecastSummary | null>(null);
  const [forecastError, setForecastError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod] = useState('this_quarter');
  const periodKey = forecastPeriod(period);
  const queryClient = useQueryClient();

  const authHeaders = useMemo(() => {
    const h: Record<string, string> = {};
    if (accessToken) h.Authorization = `Bearer ${accessToken}`;
    if (tenantId) h['x-tenant-id'] = tenantId;
    return h;
  }, [accessToken, tenantId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setData(null);
    setForecastError(null);
    fetch(`/api/crm/forecast?period=${periodKey}`, { headers: authHeaders })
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
  }, [periodKey, authHeaders]);

  const teamKey = ['forecast-team', tenantId, userId, periodKey];
  const { data: teamData, isLoading: teamLoading, error: teamError } = useQuery({
    queryKey: teamKey,
    queryFn: async ({ signal }) => {
      const qs = new URLSearchParams({ periodKey });
      const res = await fetch('/api/planning/forecast-overrides/team-summary?' + qs, { headers: authHeaders, signal });
      if (res.status === 403) throw new Error('Your role cannot view the team forecast.');
      if (!res.ok) throw new Error('Could not load team summary. Please retry.');
      const body = await res.json();
      if (!Array.isArray(body.data?.reps)) throw new Error('Team summary is unavailable.');
      return body.data as TeamSummaryPayload;
    },
    retry: false,
  });
  const currency = data?.baseCurrency;
  const fmt = (n: number | null | undefined) =>
    currency && /^[A-Z]{3}$/.test(currency) && !data?.ratesIncomplete ? new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    }).format(Number.isFinite(Number(n)) ? Number(n) : 0) : '—';

  // The upstream payload is only partially trusted: `/api/crm/forecast` can
  // return a 200 whose body lacks `stages` (e.g. a degraded/short-circuited
  // response). `data.stages.map(...)` then threw
  // "Cannot read properties of undefined (reading 'map')" and took the whole
  // page down. Normalise to arrays here and render an explicit empty state.
  const stages: ForecastStage[] = Array.isArray(data?.stages) ? data!.stages : [];
  const stagesMissing = Boolean(data) && !Array.isArray(data?.stages);
  const reps: TeamRepRow[] = Array.isArray(teamData?.reps) ? teamData!.reps : [];
  const teamTotals = teamData?.totals ?? { repTotal: 0, managerTotal: 0 };

  const overrideMutation = useMutation({
    mutationFn: async ({ repId, value, key }: { repId: string; value: number | null; key: string }) => {
      const res = await fetch('/api/planning/forecast-overrides', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ repId, periodKey: key, managerOverride: value, adjustedBy: userId }),
      });
      if (!res.ok) throw new Error('Failed to save override');
    },
    onSuccess: (_, { key }) => {
      void queryClient.invalidateQueries({ queryKey: ['forecast-team', tenantId, userId, key] });
      notify.success('Override saved');
    },
    onError: () => notify.error('Failed to save override'),
  });

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={Gauge}
        title="Sales Forecast"
        description={`Pipeline weighted by deal probability · ${periodKey}${currency ? " · " + currency : ""}`}
        actions={<select
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
          className="rounded-lg border border-outline-variant px-3 py-2 text-sm"
        >
          <option value="this_month">This Month</option>
          <option value="this_quarter">This Quarter</option>
          <option value="this_year">This Year</option>
          <option value="next_quarter">Next Quarter</option>
        </select>}
        metrics={data ? (
          <CRMMetricGrid>
            <CRMMetricCard icon={CircleDollarSign} label="Pipeline" value={fmt(data.pipeline)} tone="slate" />
            <CRMMetricCard icon={Gauge} label="Weighted" value={fmt(data.weighted)} tone="blue" />
            <CRMMetricCard icon={BadgeCheck} label="Committed" value={fmt(data.committed)} tone="orange" />
            <CRMMetricCard icon={Trophy} label="Closed Won" value={fmt(data.closed)} tone="emerald" />
          </CRMMetricGrid>
        ) : undefined}
      />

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

      {data && (!currency || data.ratesIncomplete) && (
        <p role="alert" className="text-warning">Forecast amounts are hidden until the base currency and exchange rates are available.</p>
      )}
        <CRMCard
          className="mt-10"
          title="Team rollup & overrides"
          description="Rep commits from CRM weighted totals; managers can persist an override per rep for this period."
        >

          {teamLoading ? (
            <div className="mt-4 h-32 animate-pulse rounded-xl bg-surface-container-high" />
          ) : teamError ? (
            <p className="mt-4 text-sm text-warning">{teamError.message}</p>
          ) : teamData ? (
            <>
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
                  <p className="text-xs text-on-surface-variant">Sum (rep commits)</p>
                  <p className="text-lg font-semibold text-on-surface">{fmt(teamTotals.repTotal)}</p>
                </div>
                <div className="rounded-lg border border-primary/40 bg-primary-container p-4">
                  <p className="text-xs text-primary">Sum (after overrides)</p>
                  <p className="text-lg font-semibold text-on-primary-container">{fmt(teamTotals.managerTotal)}</p>
                </div>
              </div>

              <CRMTableShell className="mt-4">
                <table className="w-full text-sm">
                  <thead className="border-b border-outline-variant bg-surface-container-low">
                    <tr>
                      <th className="px-4 py-3 text-start font-medium text-on-surface-variant">Rep</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Weighted commit</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">Override</th>
                      <th className="px-4 py-3 text-end font-medium text-on-surface-variant">% Attainment</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reps.map((rep) => (
                      <tr key={rep.repId} className="border-t border-outline-variant hover:bg-surface-container-low">
                        <td className="px-4 py-3 font-medium text-on-surface">{rep.repName}</td>
                        <td className="px-4 py-3 text-end text-on-surface">{fmt(rep.weightedCommit)}</td>
                        <td className="px-4 py-3 text-end">
                          <input
                            type="number"
                            key={periodKey + ':' + rep.repId + ':' + rep.override}
                            aria-label={'Override for ' + rep.repName}
                            disabled={!currency || data?.ratesIncomplete || overrideMutation.isPending}
                            defaultValue={rep.override ?? ''}
                            onBlur={(e) => {
                              const value = e.target.value ? Number(e.target.value) : null;
                              if (value === rep.override) return;
                              const input = e.currentTarget;
                              overrideMutation.mutate({ repId: rep.repId, value, key: periodKey }, {
                                onError: () => { input.value = String(rep.override ?? ''); },
                              });
                            }}
                            placeholder="—"
                            className="w-28 rounded border border-outline-variant px-2 py-1 text-end text-sm"
                          />
                        </td>
                        <td className={`px-4 py-3 text-end font-medium ${rep.attainment == null ? "text-muted-foreground" : (rep.attainment ?? 0) >= 100 ? 'text-success' : (rep.attainment ?? 0) >= 70 ? 'text-warning' : 'text-error'}`}>
                          {rep.attainment != null && Number.isFinite(Number(rep.attainment))
                            ? `${Number(rep.attainment).toFixed(1)}%`
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CRMTableShell>
            </>
          ) : null}
        </CRMCard>

      <AnalyticsForecastSection currency={data?.ratesIncomplete ? undefined : currency} />
    </CRMModuleShell>
  );
}
