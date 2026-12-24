'use client';

import { useAuthStore } from '@/stores/auth.store';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';

type FunnelStage = {
  stage: string;
  stageId?:string;
  nativeValues?:Record<string,number>;
  count: number;
  totalValue: number;
  conversionRate: number;
  dropOffRate: number;
  avgDaysInStage: number;
};
type FunnelData = {
  stages: FunnelStage[];
  totalDeals: number;
  totalWon: number;
  totalLost: number;
  overallConversionRate: number;
  avgSalesCycledays: number;
};

export default function FunnelPage() {
  const permitted = useAuthStore(s => s.hasPermission('deals:read') && s.hasPermission('analytics:read'));
  return permitted ? <SalesView /> : <p role="alert">Ask your workspace administrator for sales reporting access.</p>;
}

function SalesView() {
  const token = useAuthStore(s => s.accessToken);
  const [from, setFrom] = useState(() => {
    const d = new Date();
    d.setMonth(d.getMonth() - 3);
    return d.toISOString().split('T')[0];
  });
  const [to, setTo] = useState(() => new Date().toISOString().split('T')[0]);

  const { data, isLoading, isError, error, refetch } = useQuery({
    retry: false,
    queryKey: ['funnel', from, to],
    queryFn: async () => {
      const res = await fetch(
        `/api/analytics/funnel?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        {headers:token ? {Authorization:'Bearer ' + token} : {}}
      );
      if (res.status === 403) throw new Error('Access denied');
      if (!res.ok) throw new Error('Funnel data not available');
      return (await res.json()) as FunnelData;
    },
  });

  if (error?.message === 'Access denied') return <p role="alert">Ask your workspace administrator for sales reporting access.</p>;
  const maxCount = Math.max(...(data?.stages?.map((s) => s.count) ?? [1]), 1);

  return (
    <div className="p-4 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold text-on-surface ">Sales Funnel</h1>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 text-sm sm:flex">
          <label htmlFor="from" className="text-on-surface-variant">From</label>
          <input
            type="date"
            id="from" value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="rounded-lg border border-outline-variant dark:border-outline-variant bg-surface dark:bg-surface px-2 py-1 text-on-surface "
          />
          <label htmlFor="to" className="text-on-surface-variant">To</label>
          <input
            type="date"
            id="to" value={to}
            onChange={(e) => setTo(e.target.value)}
            className="rounded-lg border border-outline-variant dark:border-outline-variant bg-surface dark:bg-surface px-2 py-1 text-on-surface "
          />
        </div>
      </div>

      {data && (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-4">
          {[
            { label: 'Total Deals', value: data.totalDeals },
            { label: 'Deals Won', value: data.totalWon },
            { label: 'Deals Lost', value: data.totalLost },
            { label: 'Win Rate', value: `${data.overallConversionRate}%` },
            { label: 'Avg Sales Cycle', value: `${data.avgSalesCycledays}d` },
          ].map((m) => (
            <div key={m.label} className="rounded-xl border border-outline-variant dark:border-outline-variant bg-surface dark:bg-surface p-4">
              <p className="text-xs text-on-surface-variant dark:text-on-surface-variant uppercase tracking-wide">{m.label}</p>
              <p className="text-2xl font-bold text-on-surface mt-1">{m.value}</p>
            </div>
          ))}
        </div>
      )}

      {isError && <p role="alert">Couldn’t load the funnel. <button onClick={() => void refetch()} className="text-primary underline">Retry</button></p>}
      {isLoading && <div className="text-center py-12 text-on-surface-variant">Loading funnel data…</div>}

      {data && (
        <div className="rounded-xl border border-outline-variant dark:border-outline-variant bg-surface dark:bg-surface p-6 space-y-4">
          <h2 className="font-semibold text-on-surface ">Stage Breakdown</h2>
          <div className="space-y-3">
            {(data.stages ?? []).map((stage) => (
              <div key={stage.stageId ?? stage.stage} className="space-y-1">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium text-on-surface dark:text-outline">{stage.stage}</span>
                  <div className="flex items-center gap-4 text-on-surface-variant dark:text-on-surface-variant text-xs">
                    <span>{stage.count} deals</span>
                    <span>{stage.nativeValues ? Object.entries(stage.nativeValues).map(([code,value]) =>
                      new Intl.NumberFormat(undefined,{style:'currency',currency:code,currencyDisplay:'code'}).format(value)).join(' · ') || '—'
                      : stage.totalValue.toLocaleString()}</span>
                    {stage.conversionRate > 0 && (
                      <span className="text-success dark:text-success">→ {stage.conversionRate.toLocaleString(undefined, { maximumFractionDigits: 1 })}%</span>
                    )}
                    {stage.dropOffRate > 0 && stage.dropOffRate < 100 && (
                      <span className="text-error">drop {stage.dropOffRate}%</span>
                    )}
                  </div>
                </div>
                <div className="h-8 bg-surface-container-high dark:bg-surface-container-high rounded-lg overflow-hidden">
                  <div
                    className="h-full bg-primary dark:bg-primary rounded-lg transition-all"
                    style={{ width: `${Math.round((stage.count / maxCount) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
