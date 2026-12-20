'use client';

import { useCallback, useEffect, useState } from 'react';
import { Plus, Target } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { useUsers } from '@/hooks/use-users';
import { notify } from '@/lib/toast';
import {
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
} from '@/components/ui/crm';

interface RepAttainment {
  repId: string;
  repName: string;
  quota: number;
  actual: number;
  attainment: number;
}

export default function PlanningPage() {
  const token = useAuthStore((s) => s.accessToken);
  const usersQuery = useUsers({ limit: 100 });
  const users = usersQuery.data?.data ?? [];

  const [quotas, setQuotas] = useState<RepAttainment[]>([]);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod] = useState(new Date().toISOString().slice(0, 7));

  const [showCreate, setShowCreate] = useState(false);
  const [ownerId, setOwnerId] = useState('');
  const [targetAmount, setTargetAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [saving, setSaving] = useState(false);

  const loadQuotas = useCallback(() => {
    setLoading(true);
    fetch(`/api/planning/forecast-overrides/team-summary?periodKey=${encodeURIComponent(period)}`, {
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    })
      .then((r) => r.json())
      .then((d) => {
        const payload = d?.data;
        setQuotas(Array.isArray(payload) ? payload : (payload?.reps ?? []));
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [period, token]);

  useEffect(() => {
    loadQuotas();
  }, [loadQuotas]);

  async function handleCreateQuota(e: React.FormEvent) {
    e.preventDefault();
    const numericTarget = Number(targetAmount);
    if (!ownerId || !Number.isFinite(numericTarget) || numericTarget <= 0) {
      notify.error('Select a team member and enter a positive quota target.');
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/planning/quotas', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          ownerType: 'USER',
          ownerId,
          period,
          targetAmount: numericTarget,
          currency,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error?.message ?? err?.message ?? 'Failed to save quota');
      }
      notify.success('Quota target saved.');
      setTargetAmount('');
      setShowCreate(false);
      loadQuotas();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : 'Failed to save quota');
    } finally {
      setSaving(false);
    }
  }

  const fmt = (n: number, curr = 'USD') =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency: curr, maximumFractionDigits: 0 }).format(n);

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={Target}
        title="Sales Planning & Quotas"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="month"
              className="rounded-lg border border-outline-variant px-3 py-2 text-sm"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
            />
            <button
              type="button"
              onClick={() => setShowCreate((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-on-primary hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              Set Quota
            </button>
          </div>
        }
      />

      {showCreate ? (
        <form
          onSubmit={(e) => void handleCreateQuota(e)}
          className="mb-4 grid grid-cols-1 gap-3 rounded-xl border border-outline-variant bg-surface p-4 sm:grid-cols-4"
        >
          <label className="block text-xs text-on-surface-variant">
            Team Member
            <select
              value={ownerId}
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
              min={1}
              step="any"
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
              {['USD', 'EUR', 'GBP', 'EGP', 'AED', 'SAR', 'QAR'].map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </label>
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

      {loading ? (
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
            const pct =
              Number.isFinite(q.attainment) && q.attainment > 0
                ? Math.min(100, Math.round(q.attainment))
                : q.quota > 0
                  ? Math.min(100, Math.round((q.actual / q.quota) * 100))
                  : 0;
            return (
              <div key={q.repId} className="rounded-xl border border-outline-variant bg-surface p-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-medium text-on-surface">{q.repName}</span>
                  <span className={`text-sm font-bold ${pct >= 100 ? 'text-success' : pct >= 70 ? 'text-warning' : 'text-error'}`}>{pct}%</span>
                </div>
                <div className="mb-2 h-2 overflow-hidden rounded-full bg-surface-container-high">
                  <div className={`h-full rounded-full transition-all ${pct >= 100 ? 'bg-success' : pct >= 70 ? 'bg-warning' : 'bg-error'}`} style={{ width: `${pct}%` }} />
                </div>
                <div className="flex justify-between text-xs text-on-surface-variant">
                  <span>Achieved: {fmt(q.actual)}</span>
                  <span>
                    Target: {q.quota > 0 ? fmt(q.quota) : 'No quota set'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </CRMModuleShell>
  );
}
