'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';

type Check = { checked: number; repaired: number; mismatches: number; dealMismatches: number; stalled: boolean };

export function ReportingIntegrity() {
  const allowed = useAuthStore(s => s.hasPermission('settings:update'));
  const token = useAuthStore(s => s.accessToken);
  const tenant = useAuthStore(s => s.tenantId);
  const [result, setResult] = useState<Check | null>(null);
  const [state, setState] = useState<'loading' | 'failed' | 'ready' | 'repairing'>('loading');
  const run = useCallback(async (signal?: AbortSignal, repair = false) => {
    if (!allowed || !tenant) return;
    setState(repair ? 'repairing' : 'loading');
    try {
      const response = await fetch('/api/analytics/admin/ledgers', {
        method: repair ? 'POST' : 'GET', cache: 'no-store', signal,
        headers: { 'x-tenant-id': tenant, ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(repair ? { 'x-confirm-reconciliation': 'ledgers' } : {}) },
      });
      if (!response.ok) throw new Error();
      const body = await response.json();
      if (!body.success || !body.data) throw new Error();
      if (!signal?.aborted) { setResult(body.data); setState('ready'); }
    } catch {
      if (!signal?.aborted) setState('failed');
    }
  }, [allowed, tenant, token]);
  useEffect(() => {
    const controller = new AbortController();
    void run(controller.signal);
    return () => controller.abort();
  }, [run]);
  if (!allowed || !tenant) return null;
  if (state === 'loading' || state === 'repairing') return (
    <p className="px-3 py-2 text-sm" role="status">
      {state === 'loading' ? 'Checking report coverage…' : 'Refreshing reporting records…'}
    </p>
  );
  const retry = <button type="button" onClick={() => void run()} className="font-medium underline">Check again</button>;
  if (state === 'failed' || !result) return (
    <p role="alert" className="rounded-md bg-amber-50 p-3 text-sm text-amber-950">
      Report coverage could not be verified. Confirm totals in the source registers. {retry}
    </p>
  );
  const issue = result.stalled || result.mismatches > 0;
  return <section className={issue ? 'rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950' : 'px-3 py-2 text-sm text-on-surface-variant'}
    aria-label="Report coverage" role={issue ? 'alert' : 'status'}>
    {issue ? <strong>Reports may be incomplete. </strong> : <>Checked {result.checked} current source records. </>}
    This check excludes historical activity and records found only in reporting.{' '}
    {result.repaired > 0 && <>Refreshed {result.repaired} records. Rerun open reports. </>}
    {result.stalled && <>Some changes have been waiting over two minutes. Ask operations to check event delivery. </>}
    {result.mismatches > 0 && <>{result.mismatches} records need reconciliation. </>}
    {result.dealMismatches > 0 && <a className="underline" href="/forecast">Rebuild deals in Forecast</a>}
    {' '}{retry}
    {result.mismatches > result.dealMismatches && <details className="mt-2">
      <summary className="cursor-pointer">How to refresh reporting data</summary>
      <p>Restore lead, quote and invoice summaries from the current registers. No emails or customer transactions will be triggered.</p>
      <button type="button" className="font-medium underline" onClick={() => void run(undefined, true)}>Refresh reporting records</button>
    </details>}
  </section>;
}
