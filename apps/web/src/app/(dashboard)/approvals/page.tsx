'use client';

import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  FileCheck2,
  Filter,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  TimerReset,
} from 'lucide-react';
import { DiscountRequestCard } from '@/components/approvals/DiscountRequestCard';
import { useAuthStore } from '@/stores/auth.store';
import {
  approvalKeys,
  useApprovalQueue,
  type ApprovalStatus,
} from '@/hooks/use-approvals';
import { ApprovalDetailDrawer } from '@/components/approvals/ApprovalDetailDrawer';
import { PolicyAdmin } from '@/components/approvals/PolicyAdmin';
import {
  CRMCard,
  CRMEmptyState,
  CRMErrorState,
  CRMFilterPills,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMSidePanel,
  CRMStatusBadge,
  CRMToolbar,
} from '@/components/ui/crm';

type Scope = 'MINE' | 'ALL' | ApprovalStatus;
type View = 'inbox' | 'policies';

const SCOPES: Array<{ value: Scope; label: string }> = [
  { value: 'MINE', label: 'My Pending' },
  { value: 'ALL', label: 'All' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'ESCALATED', label: 'Escalated' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
];

type BadgeTone = 'blue' | 'emerald' | 'amber' | 'orange' | 'rose' | 'slate';

function statusTone(status: ApprovalStatus): BadgeTone {
  if (status === 'PENDING') return 'amber';
  if (status === 'ESCALATED') return 'amber';
  if (status === 'APPROVED') return 'emerald';
  if (status === 'CANCELLED') return 'slate';
  return 'rose';
}

function money(value: unknown, currency: unknown): string {
  const amount = Number(value ?? 0);
  return amount ? `${currency ?? ''} ${amount.toLocaleString()}` : '—';
}
function discount(value: unknown): string {
  const v = Number(value ?? 0);
  return v ? `${v.toLocaleString()}%` : '—';
}
function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}
function initials(value: string | undefined): string {
  return (value ?? 'Approval')
    .split(/[\s-_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');
}

import { memberLabel } from '@/lib/member-label';
import { useUsers } from '@/hooks/use-users';
import { PermissionDenied } from '@/components/ui/permission-denied';

export default function ApprovalsPage() {
  const allowed = useAuthStore(s => s.hasPermission('approvals:read'));
  return allowed ? <ApprovalWorkspace /> : <PermissionDenied permission="approvals:read" />;
}

function ApprovalWorkspace() {
  const users = useUsers();
  const directory = users.isError ? undefined : users.data?.data;
  const people = useMemo(() => new Map(directory?.map(member => [
    member.id, memberLabel(member),
  ])), [directory]);
  const person = (id: string) => people.get(id) || 'Workspace member';
  const qc = useQueryClient();
  const userId = useAuthStore((s) => s.userId);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const roles = useAuthStore((s) => s.roles);
  const isAdmin = roles.some((r) => r.toLowerCase() === 'admin') || hasPermission('settings:update');

  const [view, setView] = useState<View>('inbox');
  const [scope, setScope] = useState<Scope>(hasPermission('approvals:decide') ? 'MINE' : 'ALL');
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);

  const allQuery = useApprovalQueue(false);
  const mineQuery = useApprovalQueue(true);

  const queueError = scope === 'MINE' ? mineQuery.isError : allQuery.isError;
  const allRows = useMemo(() => allQuery.isError ? [] : allQuery.data?.data ?? [], [allQuery.data, allQuery.isError]);
  const mineRows = useMemo(() => mineQuery.isError ? [] : mineQuery.data?.data ?? [], [mineQuery.data, mineQuery.isError]);
  const scopedRows = useMemo(() => {
    if (scope === 'MINE') return mineRows;
    if (scope === 'ALL') return allRows;
    return allRows.filter((r) => r.status === scope);
  }, [scope, allRows, mineRows]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return scopedRows;
    return scopedRows.filter((r) =>
      [r.module, r.recordId, people.get(r.requestedBy), r.status, r.data?.quoteNumber, r.data?.quoteName, r.data?.customerName]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(needle))
    );
  }, [scopedRows, query, people]);

  const stats = useMemo(
    () => ({
      pending: allRows.filter((r) => r.status === 'PENDING').length,
      escalated: allRows.filter((r) => r.status === 'ESCALATED').length,
      approved: allRows.filter((r) => r.status === 'APPROVED').length,
    }),
    [allRows]
  );

  const refresh = () => qc.invalidateQueries({ queryKey: approvalKeys.all });
  const listLoading = scope === 'MINE' ? mineQuery.isLoading : allQuery.isLoading;

  return (
    <CRMModuleShell>
      <CRMPageHeader
        eyebrow="Operations"
        icon={ShieldCheck}
        title="Approvals"
        description="Review requests and manage approval rules."
        actions={
          <CRMSegmentedControl
            value={view}
            onChange={setView}
            options={
              isAdmin
                ? [
                    { value: 'inbox' as View, label: 'Inbox', icon: FileCheck2 },
                    { value: 'policies' as View, label: 'Policies', icon: SlidersHorizontal },
                  ]
                : [{ value: 'inbox' as View, label: 'Inbox', icon: FileCheck2 }]
            }
          />
        }
        metrics={
          <CRMMetricGrid>
            <CRMMetricCard icon={Clock3} label="Pending" value={stats.pending} tone="amber" />
            <CRMMetricCard icon={AlertCircle} label="Escalated" value={stats.escalated} tone="orange" />
            <CRMMetricCard icon={CheckCircle2} label="Approved" value={stats.approved} tone="emerald" />
            <CRMMetricCard icon={FileCheck2} label="In view" value={rows.length} tone="blue" />
          </CRMMetricGrid>
        }
      />

      {view === 'policies' && isAdmin ? (
        <PolicyAdmin />
      ) : (
        <section className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-w-0 space-y-6">
            <CRMToolbar>
              <CRMFilterPills value={scope} options={SCOPES} onChange={setScope} />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <label className="relative block min-w-0 sm:w-72">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    className="h-11 w-full rounded-lg border border-outline-variant bg-surface-container-low pl-10 pr-3 text-sm text-on-surface outline-none transition focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
                    placeholder="Search approvals..."
                    type="search"
                  />
                </label>
                <button
                  type="button"
                  onClick={refresh}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant transition hover:bg-surface-container-low"
                >
                  <RefreshCw className="h-4 w-4" />
                  Refresh
                </button>
              </div>
            </CRMToolbar>

            <CRMCard
              padded={false}
              title="Decision inbox"
              description={listLoading ? 'Loading approvals...' : `${rows.length} records in view`}
              actions={
                <span className="inline-flex items-center gap-2 rounded-lg bg-surface-container-high px-3 py-2 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                  <Filter className="h-4 w-4" />
                  {scope}
                </span>
              }
              className="overflow-hidden"
            >
              {queueError ? (
                <div className="p-5">
                  <CRMErrorState
                    title="Approval service is unavailable"
                    description="Refresh to try again. If this continues, ask your administrator to check your access."
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[900px] text-left text-sm">
                    <thead className="bg-surface-container-low text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                      <tr>
                        <th className="px-5 py-3">Request</th>
                        <th className="px-5 py-3">Commercial impact</th>
                        <th className="px-5 py-3">Requester</th>
                        <th className="px-5 py-3">Level</th>
                        <th className="px-5 py-3">Opened</th>
                        <th className="px-5 py-3">Status</th>
                        <th className="px-5 py-3 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-outline-variant">
                      {rows.map((row) => {
                        const data = row.data ?? {};
                        return (
                          <tr key={row.id} className="transition hover:bg-surface-container-low/80">
                            <td className="px-5 py-4">
                              <div className="flex items-center gap-3">
                                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary-container text-xs font-black text-on-primary-container">
                                  {initials(row.module)}
                                </div>
                                <div className="min-w-0">
                                  <p className="truncate font-bold text-on-surface">{row.module}</p>
                                  <p className="mt-0.5 font-mono text-xs text-on-surface-variant">{String(row.data?.quoteReference ?? row.data?.quoteNumber ?? row.module)}</p>
                                </div>
                              </div>
                            </td>
                            <td className="px-5 py-4">
                              <p className="font-bold text-on-surface">{money(data.amountExact ?? data.amount ?? data.dealValue, data.currency)}</p>
                              <p className="text-xs text-on-surface-variant">Discount {discount(data.discountPercent ?? data.requestedDiscountPercent)}</p>
                            </td>
                            <td className="px-5 py-4 font-medium text-on-surface">{person(row.requestedBy)}</td>
                            <td className="px-5 py-4 text-on-surface-variant">Step {row.currentStep + 1}</td>
                            <td className="px-5 py-4 text-on-surface-variant">{formatDate(row.createdAt)}</td>
                            <td className="px-5 py-4">
                              <CRMStatusBadge tone={statusTone(row.status)}>{row.status}</CRMStatusBadge>
                            </td>
                            <td className="px-5 py-4 text-right">
                              <button
                                type="button"
                                onClick={() => setOpenId(row.id)}
                                className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-xs font-bold text-primary transition hover:bg-primary-container"
                              >
                                Review
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                      {rows.length === 0 ? (
                        <tr>
                          <td colSpan={7}>
                            <CRMEmptyState
                              icon={listLoading ? TimerReset : FileCheck2}
                              title={listLoading ? 'Loading approval queue' : 'No approvals match this view'}
                              description={
                                listLoading
                                  ? 'Fetching request status, approvers, and commercial impact.'
                                  : 'Try another scope or search term.'
                              }
                            />
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              )}
            </CRMCard>
          </div>

          <aside className="space-y-6">
            {hasPermission('quotes:update') && hasPermission('quotes:read') && <DiscountRequestCard onCreated={refresh} />}

            <CRMSidePanel title="Awaiting my decision" description="Requests routed to you right now.">
              <div className="space-y-3">
                {mineQuery.isError ? (
                  <CRMErrorState title="Could not load your queue" description="Retry when the approval service is reachable." />
                ) : null}
                {mineRows.map((row) => (
                  <button
                    key={`mine-${row.id}`}
                    type="button"
                    onClick={() => setOpenId(row.id)}
                    className="block w-full rounded-lg border border-outline-variant bg-surface-container-low p-4 text-left transition hover:border-primary/40 hover:bg-primary-container"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate font-bold text-on-surface">{row.module}</p>
                        <p className="mt-1 truncate font-mono text-xs text-on-surface-variant">{String(row.data?.quoteReference ?? row.data?.quoteNumber ?? row.module)}</p>
                      </div>
                      <CRMStatusBadge tone={statusTone(row.status)} className="shrink-0 text-[10px]">
                        {row.status}
                      </CRMStatusBadge>
                    </div>
                  </button>
                ))}
                {!mineQuery.isError && mineRows.length === 0 ? (
                  <CRMEmptyState
                    icon={CheckCircle2}
                    title={mineQuery.isLoading ? 'Loading your approvals' : 'Nothing waiting on you'}
                    description={mineQuery.isLoading ? 'Checking requests routed to you.' : 'Your approval queue is clear.'}
                    className="p-5"
                  />
                ) : null}
              </div>
            </CRMSidePanel>

            <section className="rounded-xl bg-inverse-surface p-5 text-inverse-on-surface shadow-card">
              <h2 className="text-lg font-bold">Approval controls</h2>
              <div className="mt-4 space-y-4 text-sm text-inverse-on-surface/70">
                <ControlLine label="Routing engine" value="Policy + hierarchy" />
                <ControlLine label="Quorum" value="ALL / ANY / N-of-M" />
                <ControlLine label="Audit trail" value="Immutable events" />
                <ControlLine label="Delegation" value="Per-step delegable" />
              </div>
            </section>
          </aside>
        </section>
      )}

      {openId && [...allRows, ...mineRows].some(row => row.id === openId) ? (
        <ApprovalDetailDrawer
          requestId={openId}
          onClose={() => setOpenId(null)}
          currentUserId={userId}
          isAdmin={isAdmin}
        />
      ) : null}
    </CRMModuleShell>
  );
}

function ControlLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-inverse-on-surface/10 pb-3 last:border-0 last:pb-0">
      <span>{label}</span>
      <span className="font-bold text-inverse-on-surface">{value}</span>
    </div>
  );
}
