'use client';

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Percent, ShieldAlert, Trash2 } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';

type MarginRule = {
  id: string;
  name: string;
  legalEntityId?: string | null;
  priceBookId?: string | null;
  productCategory?: string | null;
  productId?: string | null;
  minMarginPct: number | string;
  warnMarginPct?: number | string | null;
  approverRole?: string | null;
  priority: number;
  isActive: boolean;
};

function ruleScopeBadge(rule: MarginRule): string {
  if (rule.productId) return `Product (${rule.productId})`;
  if (rule.productCategory) return `Category (${rule.productCategory})`;
  if (rule.priceBookId) return `Price Book (${rule.priceBookId})`;
  if (rule.legalEntityId) return `Legal Entity (${rule.legalEntityId})`;
  return 'Tenant Default';
}

export default function MarginRulesSettingsPage() {
  const token = useAuthStore((s) => s.accessToken);
  const tenantId = useAuthStore(s => s.tenantId);
  const userId = useAuthStore(s => s.userId);
  const qc = useQueryClient();

  const [form, setForm] = useState({
    name: '',
    productCategory: '',
    legalEntityId: '',
    minMarginPct: '15',
    warnMarginPct: '22',
    approverRole: 'SALES_DIRECTOR',
    priority: '10',
  });

  const rulesQuery = useQuery({
    queryKey: ['finance-margin-rules', tenantId, userId],
    enabled: Boolean(tenantId && userId),
    queryFn: async () => {
      const res = await fetch('/api/finance/cpq/margin-rules', {
        headers: { ...(token ? {Authorization: `Bearer ${token}`} : {}) },
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Failed to load margin rules');
      }
      return (json.data ?? []) as MarginRule[];
    },
  });

  const createRule = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/finance/cpq/margin-rules', {
        method: 'POST',
        headers: { ...(token ? {Authorization: `Bearer ${token}`} : {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          productCategory: form.productCategory.trim() || null,
          legalEntityId: form.legalEntityId.trim() || null,
          minMarginPct: Number(form.minMarginPct),
          warnMarginPct: form.warnMarginPct.trim() ? Number(form.warnMarginPct) : null,
          approverRole: form.approverRole.trim() || null,
          priority: Number(form.priority || 0),
        }),
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Failed to create margin rule');
      }
      return json.data as MarginRule;
    },
    onSuccess: () => {
      notify.success('Margin guardrail rule created');
      setForm({
        name: '',
        productCategory: '',
        legalEntityId: '',
        minMarginPct: '15',
        warnMarginPct: '22',
        approverRole: 'SALES_DIRECTOR',
        priority: '10',
      });
      qc.invalidateQueries({ queryKey: ['finance-margin-rules'] });
    },
    onError: (err) => notify.error('Create failed', err.message),
  });

  const deleteRule = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/finance/cpq/margin-rules/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { ...(token ? {Authorization: `Bearer ${token}`} : {}) },
      });
      const json = await res.json();
      if (!res.ok || json.success === false) {
        throw new Error(json.error?.message ?? json.error ?? 'Failed to delete margin rule');
      }
    },
    onSuccess: () => {
      notify.success('Margin rule deleted');
      qc.invalidateQueries({ queryKey: ['finance-margin-rules'] });
    },
    onError: (err) => notify.error('Delete failed', err.message),
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    createRule.mutate();
  }

  return (
    <div className="space-y-6 p-6">
      <header>
        <div className="flex items-center gap-2">
          <Percent className="h-6 w-6 text-primary" />
          <h1 className="text-2xl font-bold text-on-surface">CPQ Margin Guardrails</h1>
        </div>
        <p className="mt-1 text-sm text-on-surface-variant">
          Enforce minimum gross-margin floors across quotes and line items. Specificity precedence:{' '}
          <strong>Product &gt; Category &gt; Price Book &gt; Legal Entity &gt; Tenant Default</strong>.
        </p>
      </header>

      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold text-on-surface">Create Margin Floor Rule</h2>
        <form onSubmit={onSubmit} className="grid gap-3 md:grid-cols-3">
          <div>
            <label htmlFor="mr-name" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Rule Name
            </label>
            <input
              id="mr-name"
              required
              value={form.name}
              onChange={(e) => setForm((s) => ({ ...s, name: e.target.value }))}
              placeholder="Enterprise SaaS Floor"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="mr-cat" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Product Category (optional)
            </label>
            <input
              id="mr-cat"
              value={form.productCategory}
              onChange={(e) => setForm((s) => ({ ...s, productCategory: e.target.value }))}
              placeholder="Hardware / SaaS / Services"
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="mr-approver" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Required Approver Role
            </label>
            <select
              id="mr-approver"
              value={form.approverRole}
              onChange={(e) => setForm((s) => ({ ...s, approverRole: e.target.value }))}
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            >
              <option value="SALES_MANAGER">Sales Manager</option>
              <option value="SALES_DIRECTOR">Sales Director</option>
              <option value="VP_FINANCE">VP Finance</option>
              <option value="CFO">CFO</option>
            </select>
          </div>
          <div>
            <label htmlFor="mr-min" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Hard Floor Min Margin (%)
            </label>
            <input
              id="mr-min"
              type="number"
              step="0.5"
              min="0"
              max="100"
              required
              value={form.minMarginPct}
              onChange={(e) => setForm((s) => ({ ...s, minMarginPct: e.target.value }))}
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div>
            <label htmlFor="mr-warn" className="mb-1 block text-xs font-medium text-on-surface-variant">
              Advisory Warning Threshold (%)
            </label>
            <input
              id="mr-warn"
              type="number"
              step="0.5"
              min="0"
              max="100"
              value={form.warnMarginPct}
              onChange={(e) => setForm((s) => ({ ...s, warnMarginPct: e.target.value }))}
              className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
            />
          </div>
          <div className="flex items-end justify-between gap-2">
            <div className="flex-1">
              <label htmlFor="mr-prio" className="mb-1 block text-xs font-medium text-on-surface-variant">
                Priority
              </label>
              <input
                id="mr-prio"
                type="number"
                value={form.priority}
                onChange={(e) => setForm((s) => ({ ...s, priority: e.target.value }))}
                className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
              />
            </div>
            <Button type="submit" disabled={createRule.isPending}>
              {createRule.isPending ? 'Saving...' : 'Add Rule'}
            </Button>
          </div>
        </form>
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold text-on-surface">Active Margin Rules</h2>
        {rulesQuery.isError ? (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-error/40 bg-error-container/30 p-3 text-sm text-on-error-container">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            {rulesQuery.error instanceof Error ? rulesQuery.error.message : 'Unable to load margin rules'}
          </div>
        ) : rulesQuery.isLoading ? (
          <p className="text-sm text-on-surface-variant">Loading margin rules...</p>
        ) : (rulesQuery.data ?? []).length === 0 ? (
          <p className="text-sm text-on-surface-variant">
            No custom margin rules configured. The CPQ engine falls back to the 10% baseline until a rule is added.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-outline-variant text-xs uppercase text-on-surface-variant">
                <tr>
                  <th className="py-2 pr-4">Rule</th>
                  <th className="py-2 pr-4">Scope</th>
                  <th className="py-2 pr-4">Hard Floor</th>
                  <th className="py-2 pr-4">Warning</th>
                  <th className="py-2 pr-4">Approver</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/50">
                {(rulesQuery.data ?? []).map((rule) => (
                  <tr key={rule.id}>
                    <td className="py-2.5 pr-4 font-medium text-on-surface">{rule.name}</td>
                    <td className="py-2.5 pr-4 text-xs text-on-surface-variant">
                      <span className="rounded bg-surface-container-high px-2 py-0.5">
                        {ruleScopeBadge(rule)}
                      </span>
                    </td>
                    <td className="py-2.5 pr-4 font-mono font-semibold text-error">
                      {Number(rule.minMarginPct).toFixed(1)}%
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-amber-600 dark:text-amber-400">
                      {rule.warnMarginPct !== null && rule.warnMarginPct !== undefined
                        ? `${Number(rule.warnMarginPct).toFixed(1)}%`
                        : '—'}
                    </td>
                    <td className="py-2.5 pr-4 text-xs font-medium text-on-surface">
                      {rule.approverRole ?? 'Standard Approval'}
                    </td>
                    <td className="py-2.5 text-right">
                      <Button
                        type="button"
                        variant="destructive"
                        onClick={() => deleteRule.mutate(rule.id)}
                        disabled={deleteRule.isPending}
                        aria-label={`Delete ${rule.name}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
