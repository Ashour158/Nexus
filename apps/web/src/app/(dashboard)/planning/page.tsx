'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';


import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Target } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { useUsers } from '@/hooks/use-users';
import { quotaWindow,type QuotaCadence } from '@/lib/forecast-period';
import { notify } from '@/lib/toast';
import {
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
} from '@/components/ui/crm';

interface RepAttainment {
  repId: string;
  repName: string;
  quota: number | null;
  actual: number | null;
  attainment: number | null;
  quotaId: string | null;
  quotaCurrency: string | null;
  reason: string | null;
}

export default function PlanningPage() {
  return <ModuleGate path="/planning"><PlanningPageContent /></ModuleGate>;
}

function PlanningPageContent() {
  const { accessToken: token, tenantId, userId, hasPermission } = useAuthStore();
  const [month,setMonth]=useState(()=>new Date().toISOString().slice(0,7));
  const [cadence,setCadence]=useState<QuotaCadence>('month');
  const selectedWindow=quotaWindow(month,cadence);
  const period=selectedWindow?.period??'';
  const writable = hasPermission('settings:update') && selectedWindow && !selectedWindow.closed;
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [quotaId, setQuotaId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [denied, setDenied] = useState(false);
  const [meta, setMeta] = useState<{ asOf: string | null; frozenAt: string | null; baseCurrency: string | null; period: string; degradedReasons: string[] }>();
  const [revision, setRevision] = useState(0);
  const usersQuery = useUsers({ limit: 100 });
  const users = usersQuery.data?.data ?? [];

  const [quotas, setQuotas] = useState<RepAttainment[]>([]);
  const [loading, setLoading] = useState(true);


  const [showCreate, setShowCreate] = useState(false);
  const [ownerId, setOwnerId] = useState('');
  const [targetAmount, setTargetAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [saving, setSaving] = useState(false);
  const history = useQuery({
    queryKey: ['quota-history', tenantId, userId, historyId, revision],
    enabled: !!historyId,
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/planning/quotas?id=' + encodeURIComponent(historyId!), {
        signal, cache: 'no-store', headers: token ? { authorization: 'Bearer ' + token } : undefined,
      });
      const body = await response.json();
      if (!response.ok || !Array.isArray(body.data)) throw Object.assign(new Error('History unavailable'), {status:response.status});
      return body.data as Array<{ id: string; actorId: string; createdAt: string;
        after: { currency: string; targetAmount: string } | null }>;
    },
  });

  useEffect(() => {
    const controller = new AbortController();
    setQuotas([]);
    setMeta(undefined);
    setError('');
    setDenied(false);
    if(!period){setError('Choose a valid month from 2000 through 2099.');setLoading(false);return;}
    setLoading(true);
    fetch('/api/planning/forecast-overrides/team-summary?partial=true&periodKey=' + encodeURIComponent(period), {
      headers: token ? { authorization: 'Bearer ' + token } : undefined, signal: controller.signal, cache: 'no-store',
    }).then(async res => {
      if (!res.ok) throw Object.assign(new Error('Quota service unavailable.'), { status: res.status });
      const { data } = await res.json();
      if (!Array.isArray(data?.reps) || data.period !== period) throw new Error('Quota response incomplete.');
      if (controller.signal.aborted) return;
      setQuotas(data.reps);
      setMeta(data);
    }).catch(e => { if (!controller.signal.aborted) {
        if (accessDenied(e)) setDenied(true);
        else setError(e.message);
      } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token, period, revision, tenantId, userId]);

  async function handleCreateQuota(e: React.FormEvent) {
    e.preventDefault();
    if(!writable||meta?.period!==period||meta.frozenAt||saving)return;
    const numericTarget = Number(targetAmount);
    if (!ownerId || !Number.isFinite(numericTarget) || numericTarget <= 0) {
      notify.error('Select a team member and enter a positive quota target.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/planning/quotas' + (quotaId ? '?id=' + encodeURIComponent(quotaId) : ''), {
        method: quotaId ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          ...(!quotaId && { ownerType: 'USER', ownerId, period }),
          targetAmount,
          currency,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((typeof err?.error === 'string' ? err.error : err?.error?.message) ?? err?.message ?? 'Failed to save quota');
      }
      notify.success('Quota target saved.');
      setTargetAmount('');
      setShowCreate(false);
      setRevision(v => v + 1);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : 'Failed to save quota');
    } finally {
      setSaving(false);
    }
  }

  const fmt = (n: number | null, curr?: string | null) => n == null || !curr ? 'Unavailable' :
    new Intl.NumberFormat('en-US', { style: 'currency', currency: curr, maximumFractionDigits: 2 }).format(n);

  if (denied) return <PermissionDenied />;
  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={Target}
        title="Sales Planning & Quotas"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label="Target period" value={cadence} disabled={saving} className="rounded-lg border border-outline-variant px-3 py-2 text-sm" onChange={e=>{
              setCadence(e.target.value as QuotaCadence);setShowCreate(false);setHistoryId(null);
            }}>
              <option value="month">Monthly</option><option value="quarter">Quarterly</option><option value="year">Annual</option>
            </select>
            <input
              type="month" min="2000-01" max="2099-12"
              className="rounded-lg border border-outline-variant px-3 py-2 text-sm"
              value={month}
              aria-label="Quota month" disabled={saving} onChange={(e) => { setShowCreate(false); setHistoryId(null); setMonth(e.target.value); }}
            />
            {selectedWindow&&<span className="text-sm">{period} {selectedWindow.closed?' · Closed':''}</span>}
            {writable && !meta?.frozenAt && <button
              type="button"
              disabled={meta?.period!==period||saving}
              onClick={() => { setQuotaId(null); setTargetAmount(''); setOwnerId(''); setCurrency(meta?.baseCurrency || 'USD'); setShowCreate(true); }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-on-primary hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              Set Quota
            </button>}
          </div>
        }
      />

      {showCreate && writable && meta?.period===period && !meta.frozenAt ? (
        <form
          onSubmit={(e) => void handleCreateQuota(e)}
          className="mb-4 grid grid-cols-1 gap-3 rounded-xl border border-outline-variant bg-surface p-4 sm:grid-cols-4"
        >
          <label className="block text-xs text-on-surface-variant">
            Team Member
            <select
              disabled={!!quotaId} value={ownerId}
              onChange={(e) => setOwnerId(e.target.value)}
              required
              className="mt-1 w-full rounded-lg border border-outline-variant bg-surface px-2.5 py-2 text-sm text-on-surface"
            >
              <option value="">Select rep…</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {`${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email || u.id}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-xs text-on-surface-variant">
            Target Amount
            <input
              type="number"
              min={0.01}
              step="0.01"
              required
              value={targetAmount}
              onChange={(e) => setTargetAmount(e.target.value)}
              placeholder="e.g. 50000"
              className="mt-1 w-full rounded-lg border border-outline-variant bg-surface px-2.5 py-2 text-sm text-on-surface"
            />
          </label>
          <label className="block text-xs text-on-surface-variant">
            Currency
            <select
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="mt-1 w-full rounded-lg border border-outline-variant bg-surface px-2.5 py-2 text-sm text-on-surface"
            >
              {Array.from(new Set([currency,meta?.baseCurrency||'USD','USD', 'EUR', 'GBP', 'EGP', 'AED', 'SAR', 'QAR', 'BHD', 'KWD', 'OMR'])).map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </label>
          {meta.baseCurrency&&currency!==meta.baseCurrency&&<p className="text-sm sm:col-span-4" role="status">Attainment will be unavailable. The forecast is in {meta.baseCurrency}.</p>}
          <div className="flex items-end gap-2">
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save Quota'}
            </button>
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-lg border border-outline-variant px-3 py-2 text-sm"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {meta && <p className="mb-3 text-sm text-on-surface-variant">
        {meta.frozenAt ? 'Frozen' : 'CRM and planning'} · {period} UTC · Actuals as of {meta.asOf ? new Date(meta.asOf).toLocaleString() : 'unavailable'} · {meta.degradedReasons.join(' · ')}
      </p>}
      {error ? <p role="alert">{error} <button onClick={() => setRevision(v => v + 1)} className="text-primary">Retry</button></p> : loading || meta?.period !== period ? (
        <div className="space-y-2">{[1, 2, 3].map((i) => <div key={i} className="h-20 animate-pulse rounded-xl bg-surface-container-high" />)}</div>
      ) : quotas.length === 0 ? (
        <CRMEmptyState
          icon={Target}
          title="No quotas set"
          description="Set monthly or quarterly quotas to track team performance"
        />
      ) : (
        <div className="space-y-3">
          {quotas.map((q) => {
            const pct = q.attainment;
            return (
              <div key={q.repId} className="rounded-xl border border-outline-variant bg-surface p-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-medium text-on-surface">{q.repName}</span>
                  <span className={`text-sm font-bold ${pct != null && pct >= 100 ? 'text-success' : pct != null && pct >= 70 ? 'text-warning' : 'text-error'}`}>{pct == null ? 'Unavailable' : pct + '%'}</span>
                </div>
                <div className="mb-2 h-2 overflow-hidden rounded-full bg-surface-container-high">
                  <div className={`h-full rounded-full transition-all ${pct != null && pct >= 100 ? 'bg-success' : pct != null && pct >= 70 ? 'bg-warning' : 'bg-error'}`} style={{ width: `${Math.min(100, Math.max(0, pct ?? 0))}%` }} />
                </div>
                <div className="flex justify-between text-xs text-on-surface-variant">
                  <span>Achieved: {fmt(q.actual, meta.baseCurrency)}</span>
                  <span>
                    Target: {q.quota != null ? fmt(q.quota, q.quotaCurrency) : 'No quota set'}
                  </span>
                </div>
                {q.reason && <p className="mt-2 text-xs text-warning">{q.reason}</p>}
                {writable && q.quotaId && !meta.frozenAt && <button type="button" className="mt-2 text-sm text-primary" onClick={() => {
                  setQuotaId(q.quotaId); setOwnerId(q.repId); setTargetAmount(String(q.quota)); setCurrency(q.quotaCurrency!); setShowCreate(true);
                }}>Edit target</button>}
                {q.quotaId && hasPermission('settings:read') && <button type="button" className="ms-3 mt-2 text-sm text-primary"
                  aria-expanded={historyId === q.quotaId} onClick={() => setHistoryId(historyId === q.quotaId ? null : q.quotaId)}>Target history</button>}
                {q.quotaId && historyId === q.quotaId && <ul className="mt-2 text-xs text-on-surface-variant">
                  {history.isLoading ? <li>Loading changes…</li> : accessDenied(history.error) ? <li>You do not have access to quota history.</li> : history.error ? <li>History unavailable</li> :
                    history.data?.length ? history.data.map(change => {
                      const actor = users.find(user => user.id === change.actorId);
                      const name = actor ? [actor.firstName, actor.lastName].join(' ').trim() || actor.email : 'Team member';
                      return <li key={change.id}>{new Date(change.createdAt).toLocaleString()} · {name} · {change.after
                        ? fmt(Number(change.after.targetAmount), change.after.currency) : 'Removed'}</li>;
                    }) : <li>No recorded changes</li>}
                </ul>}
              </div>
            );
          })}
        </div>
      )}
    </CRMModuleShell>
  );
}
