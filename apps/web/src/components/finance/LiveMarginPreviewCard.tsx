'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Gauge, ShieldX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/stores/auth.store';
import { formatCurrency } from '@/lib/format';

export type MarginPreviewItem = {
  productId: string;
  quantity: number;
  manualOverridePrice?: number;
};

type SimulationResponse = {
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  total: number;
  marginTotal?: number;
  marginPercent?: number;
  approvalRequired: boolean;
  approvalReasons: string[];
  simulation: {
    marginHealth: 'GREEN' | 'AMBER' | 'RED' | 'UNKNOWN';
    approvalRequired: boolean;
    approverRole: string | null;
    appliedRule: {
      id: string;
      name: string;
      minMarginPct: number;
      warnMarginPct: number | null;
    } | null;
    warnings: string[];
    lineMargins: Array<{
      productId: string;
      productName: string;
      revenue: number;
      cost: number | null;
      marginPercent: number | null;
      floorBreached: boolean;
      warningTriggered: boolean;
    }>;
  };
};

export interface LiveMarginPreviewCardProps {
  live?: boolean;
  dealId?: string;
  paymentTerms?: string;
  appliedPromos?: string[];
  accountId: string;
  currency: string;
  items: MarginPreviewItem[];
  legalEntityId?: string | null;
  priceBookId?: string | null;
}

/**
 * Interactive CPQ Live Margin Guardrail Preview Card (v2.0 Engine 4 / Day 4).
 * Calls `POST /api/finance/cpq/simulate` without persisting a quote or burning
 * promo redemptions so reps see GREEN / AMBER / RED margin health before submitting.
 */
export function LiveMarginPreviewCard({
  live = false,
  dealId,
  appliedPromos,
  paymentTerms,
  accountId,
  currency,
  items,
  legalEntityId,
  priceBookId,
}: LiveMarginPreviewCardProps) {
  const token = useAuthStore((s) => s.accessToken);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SimulationResponse | null>(null);

  const canSimulate = Boolean(accountId && items.length > 0);

  const body = JSON.stringify({
    accountId, dealId, currency: currency || 'SAR', paymentTerms, appliedPromos,
    legalEntityId: legalEntityId ?? undefined, priceBookId: priceBookId ?? undefined, items,
  });
  const active = useRef<AbortController | null>(null);
  const runSimulation = useCallback(async () => {
    if (!canSimulate) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/finance/cpq/simulate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body, signal: controller.signal,
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? `Simulation failed (${res.status})`);
      }
      if (!json.data?.simulation) throw new Error('Margin information is unavailable.');
      if (!controller.signal.aborted) setResult(json.data as SimulationResponse);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to simulate margin');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [body, canSimulate, token]);

  useEffect(() => {
    setResult(null);
    setError(null);
    setLoading(false);
    const timer = live && canSimulate ? setTimeout(() => void runSimulation(), 400) : undefined;
    return () => {
      clearTimeout(timer);
      active.current?.abort();
    };
  }, [runSimulation, live, canSimulate]);

  const health = result?.simulation.marginHealth ?? 'UNKNOWN';
  const healthStyles =
    health === 'GREEN'
      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
      : health === 'AMBER'
        ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
        : health === 'RED'
          ? 'border-error/40 bg-error-container/40 text-on-error-container'
          : 'border-outline-variant bg-surface-container-low text-on-surface-variant';

  return (
    <section
      aria-label="Live CPQ margin guardrail preview"
      className="rounded-xl border border-outline-variant bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Gauge className="h-4 w-4 text-primary" />
          <h3 className="text-sm font-semibold text-on-surface">Live Margin Guardrail Check</h3>
        </div>
        <Button
          type="button"
          variant="secondary"
          disabled={!canSimulate || loading}
          onClick={() => void runSimulation()}
        >
          {loading ? 'Simulating...' : 'Simulate Margin & Approval'}
        </Button>
      </div>

      {error ? (
        <div role="alert" className="mt-3 rounded-lg border border-error/40 bg-error-container/30 p-3 text-xs text-on-error-container">
          {error}
        </div>
      ) : null}

      {result ? (
        <div className="mt-3 space-y-3">
          <div className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-xs ${healthStyles}`}>
            <div className="flex items-center gap-2 font-semibold">
              {health === 'GREEN' ? (
                <CheckCircle2 className="h-4 w-4" />
              ) : health === 'AMBER' ? (
                <AlertTriangle className="h-4 w-4" />
              ) : (
                <ShieldX className="h-4 w-4" />
              )}
              <span>
                Margin Health: {health}
                {typeof result.marginPercent === 'number'
                  ? ` (${result.marginPercent.toFixed(2)}% · ${formatCurrency(result.marginTotal ?? 0, currency)})`
                  : ' (Cost data unavailable)'}
              </span>
            </div>
            {result.simulation.approvalRequired && <strong className="text-error">Approval required before release</strong>}
            {result.simulation.approverRole ? (
              <span className="rounded bg-surface px-2 py-0.5 font-mono text-[11px] text-on-surface">
                Approver: {result.simulation.approverRole}
              </span>
            ) : null}
          </div>

          {result.simulation.appliedRule ? (
            <p className="text-xs text-on-surface-variant">
              Rule applied: <strong>{result.simulation.appliedRule.name}</strong> (Floor:{' '}
              {result.simulation.appliedRule.minMarginPct}%
              {result.simulation.appliedRule.warnMarginPct !== null
                ? `, Warn: ${result.simulation.appliedRule.warnMarginPct}%`
                : ''}
              )
            </p>
          ) : null}

          {result.approvalReasons?.length > 0 ? (
            <ul className="list-disc space-y-0.5 ps-5 text-xs text-error">
              {result.approvalReasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          ) : null}

          {result.simulation.warnings?.length > 0 ? (
            <ul className="list-disc space-y-0.5 ps-5 text-xs text-amber-700 dark:text-amber-300">
              {result.simulation.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <p className="mt-2 text-xs text-on-surface-variant">
          {live ? 'Checking margin and approval requirements…' : 'Preview margin and approval requirements before issuing this quote.'}
        </p>
      )}
    </section>
  );
}
