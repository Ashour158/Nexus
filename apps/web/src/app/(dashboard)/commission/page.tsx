'use client';

import { FinanceDenied } from '@/components/finance/finance-access';
import { accessDenied } from '@/lib/access-denied';

import Link from 'next/link';
import { useMutation } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { RecordPicker } from '@/components/crm/record-picker';

import { ExportButton } from '@/components/export/ExportButton';

import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { BadgeDollarSign, Ruler } from 'lucide-react';
import {
  CRMCard,
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';
import { formatCurrency, formatDate } from '@/lib/format';
import { useAuthStore } from '@/stores/auth.store';
import {
  useCommissionPlans,
  useRefreshStatement,
  useCreateCommissionPlan,
  useDeleteCommissionPlan,
  useAddCommissionRule,
  useDeleteCommissionRule,
  useCommissionStatements,
  useApproveStatement,
  usePayStatement,
  useStatementReview,
  type CommissionBasis,
  type CommissionStatementStatus,
  type CreateRuleInput,
} from '@/hooks/use-commission';

type Tab = 'plans' | 'statements';

const STATUS_TONES: Record<CommissionStatementStatus, 'amber' | 'blue' | 'emerald'> = {
  PENDING: 'amber',
  APPROVED: 'blue',
  PAID: 'emerald',
};

export default function CommissionPage() {
  const roles = useAuthStore((s) => s.roles);
  const userId = useAuthStore((s) => s.userId);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const isAdmin = roles.some((r) => r.toLowerCase() === 'admin');
  const canManage = isAdmin || hasPermission('commission:manage') || hasPermission('admin:*');
  const canApprove = isAdmin || hasPermission('commission:approve');

  const canRead = ['commission:read', 'commission:pay', 'commission:approve', 'commission:dispute']
    .some(permission => hasPermission(permission));
  const [tab, setTab] = useState<Tab>(canRead ? 'statements' : 'plans');
  if (!canRead && !canManage) return <FinanceDenied action="view commission statements" />;

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={BadgeDollarSign}
        title="Commission"
        description="Commission plans, rules, and rep statements"
      />
      {canRead && canManage && <CRMToolbar>
        <CRMSegmentedControl
          value={tab}
          onChange={setTab}
          options={[
            { value: 'statements' as Tab, label: 'Statements' },
            { value: 'plans' as Tab, label: 'Plans & Rules' },
          ]}
        />
      </CRMToolbar>}

      {(tab === 'plans' || !canRead) && canManage ? <PlansView /> : null}
      {(tab === 'statements' || !canManage) && canRead ? (
        <StatementsView isAdmin={canManage || canApprove || hasPermission('commission:pay')} canApprove={canApprove} currentUserId={userId ?? ''} />
      ) : null}
    </CRMModuleShell>
  );
}

// ── Plans & rules (admin) ────────────────────────────────────────────────
function PlansView() {
  const { data: plans, isLoading } = useCommissionPlans();
  const createPlan = useCreateCommissionPlan();
  const deletePlan = useDeleteCommissionPlan();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [threshold, setThreshold] = useState('100');
  const [basis, setBasis] = useState<CommissionBasis>('REVENUE');

  const submit = () => {
    if (!name.trim()) return;
    createPlan.mutate(
      { name: name.trim(), description: description.trim() || undefined, basis, settlementPercent: basis === 'CASH' ? Number(threshold) : undefined },
      {
        onSuccess: () => {
          setName('');
          setDescription('');
          setBasis('REVENUE');
        },
      },
    );
  };

  return (
    <div className="space-y-6">
      <CRMCard title="New commission plan">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
          <Input placeholder="Plan name" value={name} onChange={(e) => setName(e.target.value)} />
          <Input
            placeholder="Description (optional)"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="md:col-span-2"
          />
          <Select value={basis} onChange={(e) => setBasis(e.target.value as CommissionBasis)}>
            <option value="REVENUE">Revenue basis</option>
            <option value="MARGIN">Margin basis</option>
            <option value="CASH">Cleared cash</option>
          </Select>
          {basis === 'CASH' && <label className="text-sm">Minimum settled invoices as % of booked value
            <Input type="number" min={1} max={100} value={threshold} onChange={e => setThreshold(e.target.value)} required />
          </label>}
        </div>
        <div className="mt-3">
          <Button onClick={submit} disabled={createPlan.isPending || !name.trim()}>
            {createPlan.isPending ? 'Creating…' : 'Create plan'}
          </Button>
        </div>
      </CRMCard>

      {isLoading ? (
        <div className="animate-pulse space-y-3">
          {[1, 2].map((i) => (
            <div key={i} className="h-28 rounded-xl bg-surface-container-high" />
          ))}
        </div>
      ) : !plans || plans.length === 0 ? (
        <CRMCard padded={false}>
          <CRMEmptyState icon={Ruler} title="No commission plans" description="Create a plan above to start computing commissions" />
        </CRMCard>
      ) : (
        <div className="space-y-4">
          {plans.map((plan) => (
            <div key={plan.id} className="rounded-xl border border-outline-variant bg-surface p-4">
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold text-on-surface">{plan.name}</h3>
                    <span className="rounded bg-surface-container-high px-2 py-0.5 text-xs font-medium text-on-surface">{plan.basis}</span>
                    <span
                      className={`rounded px-2 py-0.5 text-xs font-medium ${
                        plan.isActive ? 'bg-success-container text-on-success-container' : 'bg-surface-container-high text-on-surface-variant'
                      }`}
                    >
                      {plan.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  {plan.description ? <p className="mt-0.5 text-xs text-on-surface-variant">{plan.description}</p> : null}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (confirm(`Delete plan "${plan.name}" and all its rules?`)) deletePlan.mutate(plan.id);
                  }}
                >
                  Delete
                </Button>
              </div>
              <RulesEditor planId={plan.id} rules={plan.rules} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function RulesEditor({ planId, rules }: { planId: string; rules: import('@/hooks/use-commission').CommissionRule[] }) {
  const addRule = useAddCommissionRule();
  const deleteRule = useDeleteCommissionRule();
  const [draft, setDraft] = useState<CreateRuleInput>({ ratePercent: '' });

  const submit = () => {
    if (draft.ratePercent === '' || draft.ratePercent === undefined) return;
    addRule.mutate(
      { planId, data: draft },
      { onSuccess: () => setDraft({ ratePercent: '' }) },
    );
  };

  return (
    <div className="mt-3 border-t border-outline-variant pt-3">
      <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-on-surface-variant">Rules</h4>
      {rules.length === 0 ? (
        <p className="mb-2 text-xs text-on-surface-variant">No rules yet — add one below.</p>
      ) : (
        <div className="mb-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-on-surface-variant">
                <th className="py-1 pr-3">Rate %</th>
                <th className="py-1 pr-3">Role</th>
                <th className="py-1 pr-3">Owner</th>
                <th className="py-1 pr-3">Product</th>
                <th className="py-1 pr-3">Tier min</th>
                <th className="py-1 pr-3">Tier max</th>
                <th className="py-1 pr-3">Priority</th>
                <th className="py-1" />
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.id} className="border-t border-outline-variant">
                  <td className="py-1 pr-3 font-medium">{r.ratePercent}%</td>
                  <td className="py-1 pr-3 text-on-surface-variant">{r.appliesToRole ?? '—'}</td>
                  <td className="py-1 pr-3 text-on-surface-variant">{r.ownerId ?? '—'}</td>
                  <td className="py-1 pr-3 text-on-surface-variant">{r.productId ?? '—'}</td>
                  <td className="py-1 pr-3 text-on-surface-variant">{r.tierMinAmount ?? '—'}</td>
                  <td className="py-1 pr-3 text-on-surface-variant">{r.tierMaxAmount ?? '—'}</td>
                  <td className="py-1 pr-3 text-on-surface-variant">{r.priority}</td>
                  <td className="py-1 text-right">
                    <button
                      type="button"
                      className="text-xs text-error hover:underline"
                      onClick={() => deleteRule.mutate(r.id)}
                    >
                      remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-8">
        <Input
          placeholder="Rate %"
          value={String(draft.ratePercent ?? '')}
          onChange={(e) => setDraft((d) => ({ ...d, ratePercent: e.target.value }))}
        />
        <Input
          placeholder="Role"
          value={draft.appliesToRole ?? ''}
          onChange={(e) => setDraft((d) => ({ ...d, appliesToRole: e.target.value || undefined }))}
        />
        <RecordPicker field="ownerId" value={draft.ownerId ?? ''} onChange={value => setDraft(d => ({ ...d, ownerId: value || undefined }))} />
        <RecordPicker field="productId" value={draft.productId ?? ''} onChange={value => setDraft(d => ({ ...d, productId: value || undefined }))} />
        <Input
          placeholder="Tier min"
          value={draft.tierMinAmount === undefined ? '' : String(draft.tierMinAmount)}
          onChange={(e) => setDraft((d) => ({ ...d, tierMinAmount: e.target.value || undefined }))}
        />
        <Input
          placeholder="Tier max"
          value={draft.tierMaxAmount === undefined ? '' : String(draft.tierMaxAmount)}
          onChange={(e) => setDraft((d) => ({ ...d, tierMaxAmount: e.target.value || undefined }))}
        />
        <Input
          placeholder="Priority"
          value={draft.priority === undefined ? '' : String(draft.priority)}
          onChange={(e) =>
            setDraft((d) => ({ ...d, priority: e.target.value === '' ? undefined : Number(e.target.value) }))
          }
        />
        <Button size="sm" onClick={submit} disabled={addRule.isPending || draft.ratePercent === ''}>
          Add rule
        </Button>
      </div>
    </div>
  );
}

// ── Statements ────────────────────────────────────────────────────────────
function StatementsView({
  isAdmin,
  canApprove,
  currentUserId,
}: {
  isAdmin: boolean;
  canApprove: boolean;
  currentUserId: string;
}) {
  const refresh = useRefreshStatement();
  const [status, setStatus] = useState<CommissionStatementStatus | ''>('');
  const [period, setPeriod] = useState('');

  const canPay = useAuthStore(s => s.hasPermission('commission:pay'));
  const canDispute = useAuthStore(s => s.hasPermission('commission:dispute'));
  const review = useStatementReview();
  const [editing, setEditing] = useState<{ id: string; action: 'pay' | 'dispute' | 'resolve' }>();
  // The API also scopes individual readers to their own statements.
  const filters = useMemo(
    () => ({
      ownerId: isAdmin ? undefined : currentUserId,
      status: status || undefined,
      periodMonth: period || undefined,
    }),
    [isAdmin, currentUserId, status, period],
  );

  const { data: statements, isLoading, isError, error } = useCommissionStatements(filters);
  const approve = useApproveStatement();
  const pay = usePayStatement();
  const downloadReview = useMutation({
    mutationFn: () => apiClients.incentive.get('/commission/payroll-reconciliation', { params: filters }),
    onSuccess: data => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'commission-payroll-review.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });

  return (
    <div className="space-y-4">
      <CRMToolbar>
        <div className="flex flex-wrap items-center gap-3">
        {!isError && !isLoading && <ExportButton module="commissions" filters={filters} />}
        {(canApprove || canPay) && <Button type="button" variant="secondary" disabled={downloadReview.isPending || isLoading || isError}
          onClick={() => downloadReview.mutate()}>Download payroll reconciliation</Button>}
        {downloadReview.isError && <p role="alert">Could not download payroll reconciliation. Narrow the filters and retry.</p>}
        <Select value={status} onChange={(e) => setStatus(e.target.value as CommissionStatementStatus | '')} className="w-44">
          <option value="">All statuses</option>
          <option value="PENDING">Pending</option>
          <option value="APPROVED">Approved</option>
          <option value="PAID">Paid</option>
        </Select>
        <Input
          placeholder="Period (YYYY-MM)"
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
          className="w-44"
        />
        </div>
      </CRMToolbar>

      {accessDenied(error) ? <FinanceDenied action="view commission statements" /> : isError ? (
        <p role="alert" className="rounded-lg bg-error-container p-4 text-sm text-on-error-container">
          Unable to load commission statements. Narrow the month or status to 5,000 statements or fewer and retry.
        </p>
      ) : isLoading ? (
        <div className="animate-pulse space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-12 rounded-lg bg-surface-container-high" />
          ))}
        </div>
      ) : !statements || statements.length === 0 ? (
        <CRMCard padded={false}>
          <CRMEmptyState
            icon={BadgeDollarSign}
            title="No commission statements"
            description={isAdmin ? 'Statements appear here as deals are won' : 'Your commission statements will appear here'}
          />
        </CRMCard>
      ) : (
        <CRMTableShell>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-outline-variant text-left text-xs text-on-surface-variant">
                <th className="px-4 py-2">Period</th>
                {isAdmin ? <th className="px-4 py-2">Owner</th> : null}
                <th className="px-4 py-2">Deal</th>
                <th className="px-4 py-2">Base</th>
                <th className="px-4 py-2">Rate</th>
                <th className="px-4 py-2">Commission</th>
                <th className="px-4 py-2">Status</th>
                <th className="px-4 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {statements.map((s) => (
                <tr key={s.id} className="border-b border-outline-variant last:border-0">
                  <td className="px-4 py-2 text-on-surface">{s.periodMonth}</td>
                  {isAdmin ? <td className="px-4 py-2 text-on-surface-variant">{s.ownerName || s.ownerId}</td> : null}
                  <td className="px-4 py-2 text-on-surface-variant"><Link className="text-primary underline" href={'/deals/' + encodeURIComponent(s.dealId)}>{s.dealId}</Link></td>
                  <td className="px-4 py-2 text-on-surface">{formatCurrency(s.baseAmount, s.currency)}</td>
                  <td className="px-4 py-2 text-on-surface">{s.ratePercent}%</td>
                  <td className="px-4 py-2 font-medium text-on-surface">
                    {formatCurrency(s.commissionAmount, s.currency)}
                  </td>
                  <td className="px-4 py-2">
                    <CRMStatusBadge tone={STATUS_TONES[s.status]}>
                      {s.disputed ? 'Disputed' : s.holdReason ? 'On hold' : s.status}
                    </CRMStatusBadge>
                    {s.holdReason && <p className="text-xs">{s.holdReason}</p>}
                    {Number(s.adjustmentDue ?? 0) !== 0 && <p className="text-xs">Payroll adjustment due {s.currency} {s.adjustmentDue}</p>}
                    {s.approvedAt ? (
                      <span className="ml-1 text-[10px] text-on-surface-variant">Approved by {s.approverName || s.approvedBy} · {formatDate(s.approvedAt)}</span>
                    ) : null}
                    {s.paidAt && <p className="text-xs">Confirmed by {s.confirmerName || s.paidBy || 'Legacy record'} · {new Date(s.paidAt).toLocaleString()} · {s.paymentReference}</p>}
                    {s.disputeHistory?.map((d, index) => <p className="text-xs" key={index}>
                      {d.resolved ? 'Resolution' : 'Dispute'} · {(d.actor === s.ownerId ? s.ownerName : d.actor === s.approvedBy ? s.approverName : null) || d.actor} · {formatDate(d.at)} · {d.note}
                    </p>)}
                  </td>
                  <td className="px-4 py-2 text-right">
                    {canApprove && (s.basis === 'CASH' || s.basis === 'MARGIN') && <Button size="sm" variant="outline" onClick={() => refresh.mutate(s.id)} disabled={refresh.isPending}>Reconcile</Button>}
                    {s.status === 'APPROVED' && (!s.approvedBy || s.ownerId === s.approvedBy) && <p>Independent approval required</p>}
                    {canApprove && currentUserId !== s.ownerId && !s.disputed && !s.holdReason &&
                      (s.status === 'PENDING' || (s.status === 'APPROVED' && (!s.approvedBy || s.ownerId === s.approvedBy))) ? (
                      <Button size="sm" variant="outline" onClick={() => approve.mutate(s.id)} disabled={approve.isPending}>
                        Approve
                      </Button>
                    ) : null}
                    {canPay && !s.disputed && !s.holdReason && s.status === 'APPROVED' &&
                      s.approvedBy && currentUserId !== s.ownerId && currentUserId !== s.approvedBy && s.approvedBy !== s.ownerId &&
                      <Button size="sm" onClick={() => setEditing({ id: s.id, action: 'pay' })}>Confirm payment</Button>}
                    {canDispute && currentUserId === s.ownerId && !s.disputed &&
                      <Button size="sm" variant="outline" onClick={() => setEditing({ id: s.id, action: 'dispute' })}>Dispute</Button>}
                    {canApprove && s.disputed && currentUserId !== s.ownerId &&
                      <Button size="sm" variant="outline" onClick={() => setEditing({ id: s.id, action: 'resolve' })}>Resolve</Button>}
                    {editing?.id === s.id && <form className="mt-2 grid min-w-52 gap-2 text-left" key={editing.action} onSubmit={event => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      const note = String(form.get('note') ?? '').trim();
                      const close = () => setEditing(current => current?.id === s.id ? undefined : current);
                      if (editing.action === 'pay') {
                        pay.mutate({ id: s.id, reference: note, amount: String(form.get('amount')), currency: s.currency }, { onSuccess: close });
                      } else review.mutate({ id: s.id, action: editing.action, note }, { onSuccess: close });
                    }}>
                      {editing.action === 'pay' && <label>Amount paid ({s.currency})
                        <Input name="amount" inputMode="decimal" required autoComplete="off" />
                      </label>}
                      <label>{editing.action === 'pay' ? 'Payroll reference' : editing.action === 'resolve' ? 'Resolution' : 'Reason for dispute'}
                        <Input name="note" required minLength={editing.action === 'pay' ? 1 : 4} maxLength={editing.action === 'pay' ? 120 : 1000} />
                      </label>
                      <div><Button size="sm" type="submit" disabled={pay.isPending || review.isPending}>
                        {editing.action === 'pay' ? 'Record payment' : 'Save review'}
                      </Button>
                      <Button type="button" size="sm" variant="outline" onClick={() => setEditing(undefined)}>Cancel</Button></div>
                    </form>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CRMTableShell>
      )}
    </div>
  );
}
