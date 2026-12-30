'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

interface NumberConfig {
  prefix: string;
  separator: string;
  includeYear: boolean;
  padding: number;
  resetYearly: boolean;
  nextSequence: number;
  lastYear?: number | null;
  gaps?: { first: number; last: number }[];
  moreGaps?: boolean;
}
interface ApprovalTier {
  id: string;
  name: string;
  level: number;
  minAmount: string | null;
  minDiscountPercent: string | null;
  approverRole: string | null;
  isActive: boolean;
}

export default function QuoteSettingsPage() {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  return <QuoteSettings key={JSON.stringify([tenant,actor])} />;
}

function QuoteSettings() {
  const qc = useQueryClient();
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const roles = useAuthStore((s) => s.roles);
  const tenant = useAuthStore(s => s.tenantId);
  const superAdmin = roles.includes('SUPER_ADMIN') && hasPermission('settings:update');
  const isAdmin = superAdmin || roles.some((r) => r.toLowerCase() === 'admin') || hasPermission('settings:update');

  const cfgQuery = useQuery<NumberConfig>({
    queryKey: ['quote-number-config', tenant], enabled: superAdmin && Boolean(tenant),
    queryFn: () => apiClients.finance.get<NumberConfig>('/quotes/config/numbering'),
  });
  const tiersQuery = useQuery<ApprovalTier[]>({
    queryKey: ['quote-approval-tiers', tenant], enabled: isAdmin && Boolean(tenant),
    queryFn: () => apiClients.finance.get<ApprovalTier[]>('/quotes/config/approval-tiers'),
  });

  const [cfg, setCfg] = useState<NumberConfig | null>(null);
  useEffect(() => {
    const value = cfgQuery.data;
    setCfg(!value ? null : value.resetYearly && value.includeYear && value.lastYear != null && value.lastYear !== new Date().getUTCFullYear()
      ? { ...value, nextSequence: 1 } : value);
  }, [cfgQuery.data]);

  const saveCfg = useMutation({
    mutationFn: (body: Partial<NumberConfig>) => apiClients.finance.put('/quotes/config/numbering', body),
    onSuccess: () => {
      notify.success('Numbering saved');
      qc.invalidateQueries({ queryKey: ['quote-number-config'] });
    },
    onError: (e: Error) => notify.error('Save failed', e.message),
  });

  const [tierForm, setTierForm] = useState({ name: '', level: 1, minAmount: '', minDiscountPercent: '' });
  const addTier = useMutation({
    mutationFn: () =>
      apiClients.finance.post('/quotes/config/approval-tiers', {
        name: tierForm.name,
        level: Number(tierForm.level),
        minAmount: tierForm.minAmount ? Number(tierForm.minAmount) : undefined,
        minDiscountPercent: tierForm.minDiscountPercent ? Number(tierForm.minDiscountPercent) : undefined,
      }),
    onSuccess: () => {
      notify.success('Approval tier added');
      setTierForm({ name: '', level: 1, minAmount: '', minDiscountPercent: '' });
      qc.invalidateQueries({ queryKey: ['quote-approval-tiers'] });
    },
    onError: (e: Error) => notify.error('Add failed', e.message),
  });
  const delTier = useMutation({
    mutationFn: (id: string) => apiClients.finance.delete(`/quotes/config/approval-tiers/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['quote-approval-tiers'] }),
  });

  if (!isAdmin) {
    return (
      <div className="px-6 py-8">
        <div className="rounded-lg border border-warning/30 bg-warning-container p-6 text-sm text-on-warning-container">
          Quote administration is restricted to admins.
        </div>
      </div>
    );
  }

  const preview = cfg
    ? [cfg.prefix, cfg.includeYear ? new Date().getUTCFullYear() : null, String(cfg.nextSequence).padStart(Math.min(10, Math.max(1, cfg.padding)), '0')]
        .filter((x) => x !== null)
        .join(cfg.separator)
    : '…';

  return (
    <div className="space-y-6 px-6 py-6">
      <header>
        <h1 className="text-2xl font-semibold text-on-surface">Quote administration</h1>
        <p className="text-sm text-on-surface-variant">Control quote numbering and multi-level approval thresholds.</p>
      </header>

      {superAdmin && (
      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="text-sm font-bold text-on-surface">Auto-numbering</h2>
        <p className="mt-1 text-xs text-on-surface-variant">Number preview <span className="font-mono font-semibold text-primary">{preview}</span>. Issued, archived and imported numbers are skipped. Renewals share the REN series when formats match.</p>
        {Boolean(cfgQuery.data?.gaps?.length) && <p className="mt-2 text-sm" role="status">
          Unassigned sequences in the saved series include custom starts and skipped ranges.{' '}
          {cfgQuery.data?.gaps?.map(({ first, last }) => first === last ? first : first + '–' + last).join(', ')}
          {cfgQuery.data?.moreGaps ? ' (first 10 ranges shown)' : ''}
        </p>}
        {cfgQuery.isError ? <p role="alert">Cannot load quote numbering. <button onClick={() => void cfgQuery.refetch()}>Retry</button></p> : cfg ? (
          <div className="mt-4 grid gap-4 md:grid-cols-3">
            <label className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">
              Prefix
              <Input value={cfg.prefix} onChange={(e) => setCfg({ ...cfg, prefix: e.target.value })} />
            </label>
            <label className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">
              Separator
              <Input value={cfg.separator} onChange={(e) => setCfg({ ...cfg, separator: e.target.value })} />
            </label>
            <label className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">
              Padding (digits)
              <Input type="number" min={1} max={10} value={cfg.padding} onChange={(e) => setCfg({ ...cfg, padding: Number(e.target.value) })} />
            </label>
            <label className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">
              Next sequence
              <Input type="number" min={1} value={cfg.nextSequence} onChange={(e) => setCfg({ ...cfg, nextSequence: Number(e.target.value) })} />
            </label>
            <label className="flex items-center gap-2 self-end text-sm text-on-surface">
              <input type="checkbox" checked={cfg.includeYear} onChange={(e) => setCfg({ ...cfg, includeYear: e.target.checked })} />
              Include year
            </label>
            <label className="flex items-center gap-2 self-end text-sm text-on-surface">
              <input type="checkbox" checked={cfg.resetYearly} onChange={(e) => setCfg({ ...cfg, resetYearly: e.target.checked })} />
              Reset yearly
            </label>
          </div>
        ) : (
          <p className="mt-3 text-sm text-on-surface-variant">Loading…</p>
        )}
        <div className="mt-4">
          {cfg?.resetYearly && !cfg.includeYear && <p role="alert">Include the year or disable annual reset to avoid duplicate numbers.</p>}
          <Button onClick={() => cfg && saveCfg.mutate(cfg)} isLoading={saveCfg.isPending} disabled={!cfg || !Number.isSafeInteger(cfg.nextSequence) || cfg.nextSequence < 1 || cfg.nextSequence > 2147483646 || (cfg.resetYearly && !cfg.includeYear)}>
            Save numbering
          </Button>
        </div>
      </section>)}

      {/* Approval tiers */}
      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="text-sm font-bold text-on-surface">Approval thresholds</h2>
        <p className="mt-1 text-xs text-on-surface-variant">A quote needs the highest level of any tier whose amount / discount % it crosses.</p>
        <div className="mt-4 overflow-x-auto rounded-lg border border-outline-variant">
          <table className="min-w-full text-sm">
            <thead className="bg-surface-container-low text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-3 py-2 text-start">Name</th>
                <th className="px-3 py-2 text-center">Level</th>
                <th className="px-3 py-2 text-end">Min amount</th>
                <th className="px-3 py-2 text-end">Min discount %</th>
                <th className="px-3 py-2 text-end"> </th>
              </tr>
            </thead>
            <tbody>
              {(tiersQuery.data ?? []).map((t) => (
                <tr key={t.id} className="border-t border-outline-variant">
                  <td className="px-3 py-2 font-medium">{t.name}</td>
                  <td className="px-3 py-2 text-center">L{t.level}</td>
                  <td className="px-3 py-2 text-end">{t.minAmount ? Number(t.minAmount).toLocaleString() : '—'}</td>
                  <td className="px-3 py-2 text-end">{t.minDiscountPercent ? `${Number(t.minDiscountPercent)}%` : '—'}</td>
                  <td className="px-3 py-2 text-end">
                    <Button variant="destructive" onClick={() => delTier.mutate(t.id)}>Remove</Button>
                  </td>
                </tr>
              ))}
              {(tiersQuery.data ?? []).length === 0 ? (
                <tr><td colSpan={5} className="px-3 py-6 text-center text-on-surface-variant">{tiersQuery.isError ? 'Approval thresholds could not be loaded.' : tiersQuery.isLoading ? 'Loading thresholds…' : 'No amount or discount thresholds. Margin and workflow policies still apply.'}</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-5">
          <Input placeholder="Tier name" value={tierForm.name} onChange={(e) => setTierForm({ ...tierForm, name: e.target.value })} />
          <Input type="number" min={1} placeholder="Level" value={tierForm.level} onChange={(e) => setTierForm({ ...tierForm, level: Number(e.target.value) })} />
          <Input type="number" min={0} placeholder="Min amount" value={tierForm.minAmount} onChange={(e) => setTierForm({ ...tierForm, minAmount: e.target.value })} />
          <Input type="number" min={0} max={100} placeholder="Min discount %" value={tierForm.minDiscountPercent} onChange={(e) => setTierForm({ ...tierForm, minDiscountPercent: e.target.value })} />
          <Button onClick={() => addTier.mutate()} isLoading={addTier.isPending} disabled={!tierForm.name || (!tierForm.minAmount && !tierForm.minDiscountPercent)}>
            Add tier
          </Button>
        </div>
      </section>
    </div>
  );
}
