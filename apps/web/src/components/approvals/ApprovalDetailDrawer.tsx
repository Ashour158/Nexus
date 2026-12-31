'use client';

import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  Loader2,
  ShieldCheck,
  UserCog,
  X,
  XCircle,
} from 'lucide-react';
import {
  useApprovalRequest,
  useApproveRequest,
  useCancelRequest,
  useDelegateRequest,
  useRejectRequest,
  type ApprovalStep,
  type StepStatus,
} from '@/hooks/use-approvals';
import { useCustomerLabels } from '@/hooks/use-customer-labels';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';
import { cn } from '@/lib/cn';

function stepTone(status: StepStatus): string {
  switch (status) {
    case 'APPROVED':
      return 'bg-success-container text-on-success-container ring-success/30';
    case 'REJECTED':
      return 'bg-error-container text-error ring-error/30';
    case 'DELEGATED':
      return 'bg-primary-container text-primary ring-primary/30';
    case 'SKIPPED':
      return 'bg-surface-container-high text-on-surface-variant ring-outline-variant';
    default:
      return 'bg-warning-container text-on-warning-container ring-warning/30';
  }
}

function formatWhen(value?: string | null): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}

interface Props {
  requestId: string;
  onClose: () => void;
  currentUserId: string | null;
  isAdmin: boolean;
}

export function ApprovalDetailDrawer({ requestId, onClose, currentUserId, isAdmin }: Props) {
  const label = useWorkspaceLabel();
  const directory = useUsers({ isActive: true }).data?.data ?? [];
  const hasPermission = useAuthStore(s => s.hasPermission);
  const person = (id: string) => {
    const user = directory.find(item => item.id === id);
    return user ? [user.firstName, user.lastName].join(' ') : 'Workspace member';
  };
  const detail = useApprovalRequest(requestId);
  const approve = useApproveRequest();
  const reject = useRejectRequest();
  const delegate = useDelegateRequest();
  const cancel = useCancelRequest();

  const [comment, setComment] = useState('');
  const [delegateTo, setDelegateTo] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const request = detail.data;
  const accountId = !request?.data?.customerName && typeof request?.data?.accountId === 'string' ? request.data.accountId : '';
  const accounts = useCustomerLabels('accounts', [accountId]);
  const accountName = accounts.label(accountId);
  const eligible = useUsers({ isActive: true, forApproval: hasPermission('approvals:delegate') }).data?.data ?? [];
  const steps = request?.steps ?? [];
  const missingReview = Boolean(request?.data?.quoteVersion && ['quote', 'quote.discount_request'].includes(request.module) &&
    ((!request.data.customerName && !accountName) || !Array.isArray(request.data.reviewLines) ||
      !request.data.reviewLines.length || (request.data.taxAmount == null && request.data.currentTaxAmount == null)));
  const acting = approve.isPending || reject.isPending || delegate.isPending || cancel.isPending;

  const myPendingStep = steps.find(
    (s) => s.status === 'PENDING' &&
      (s.delegatedUntil && Date.parse(s.delegatedUntil) <= Date.now() ? s.delegatedFrom : s.approverId) === currentUserId &&
      !steps.some(other => other.order < s.order && other.status === 'PENDING')
  );
  const canDecide =
    (request?.status === 'PENDING' || request?.status === 'ESCALATED') &&
    Boolean(myPendingStep) && hasPermission('approvals:decide') && currentUserId !== request.requestedBy;
  const canCancel =
    (request?.status === 'PENDING' || request?.status === 'ESCALATED') &&
    (isAdmin || request?.requestedBy === currentUserId);

  // Group steps into levels by `order` for the quorum-aware timeline.
  const levels = Array.from(new Set(steps.map((s) => s.order))).sort((a, b) => a - b);

  const doApprove = () => {
    setError(null);
    approve.mutate({ id: requestId, comment: comment.trim() || undefined }, { onSuccess: () => setComment('') });
  };
  const doReject = () => {
    if (!comment.trim()) {
      setError('A comment is required to reject.');
      return;
    }
    setError(null);
    reject.mutate({ id: requestId, comment: comment.trim() }, { onSuccess: () => setComment('') });
  };
  const doDelegate = () => {
    if (!delegateTo.trim()) {
      setError('Select another approver first.');
      return;
    }
    setError(null);
    delegate.mutate(
      { id: requestId, delegateTo: delegateTo.trim(), comment: comment.trim() || undefined },
      {
        onSuccess: () => {
          setDelegateTo('');
          setComment('');
        },
      }
    );
  };
  const doCancel = () => {
    setError(null);
    cancel.mutate({ id: requestId }, { onSuccess: onClose });
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-on-surface/40" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Approval detail"
        className="flex h-full w-full max-w-md flex-col overflow-y-auto bg-surface shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-outline-variant bg-surface px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary-container text-[#4f46e5]">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-on-surface">
                {request?.module ?? 'Approval'} request
              </h2>
              <p className="font-mono text-xs text-on-surface-variant">{String(request?.data?.quoteReference ?? request?.module ?? 'Review')}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-on-surface-variant transition hover:bg-surface-container-high hover:text-on-surface-variant"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        </header>

        <div className="flex-1 space-y-6 px-5 py-5">
          {detail.isLoading ? (
            <div className="flex items-center gap-2 text-sm text-on-surface-variant">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading request…
            </div>
          ) : detail.isError ? (
            <div className="flex items-start gap-2 rounded-lg bg-error-container p-3 text-sm text-error">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              Could not load this request. The approval service may be offline.
            </div>
          ) : request ? (
            <>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <Meta label="Status" value={request.status} />
                <Meta label="Current level" value={String(request.currentStep + 1)} />
                <Meta label="Requested by" value={person(request.requestedBy)} />
                {accountId && (accounts.failed
                  ? <button type="button" onClick={() => void accounts.retry()}>{label('Retry customer name')}</button>
                  : <Meta label={label('Customer')} value={accountName ?? (accounts.pending ? label('Loading…') : label('Unavailable in your scope'))} />)}
                {Object.entries({ quoteReference: 'Quote', quoteNumber: 'Quote number', quoteName: 'Name', customerName: 'Customer', amount: request.module === 'quote.discount_request' ? 'Requested net before tax' : 'Amount', currency: 'Currency',
                  subtotal: 'Subtotal', taxAmount: 'Tax', currentTaxAmount: 'Current tax before requested discount', total: 'Total', discountAmount: 'Discount', discountPercent: 'Discount (%)',
                  marginPct: 'Margin (%)', marginTotal: 'Margin', marginPercent: 'Margin (%)', quoteVersion: 'Revision', reason: 'Reason' }).map(([key, label]) => {
                  const value = key === 'amount' ? request.data?.amountExact ?? request.data?.amount : request.data?.[key];
                  return typeof value === 'string' || typeof value === 'number'
                    ? <Meta key={key} label={label} value={String(value)} /> : null;
                })}
                <Meta label="Opened" value={formatWhen(request.createdAt)} />
                {request.policy?.name ? <Meta label="Policy" value={request.policy.name} /> : null}
              </dl>
              {Array.isArray(request.data?.reviewLines) && request.data.reviewLines.length > 0 && (
                <table className="w-full text-left text-sm">
                  <caption>Submitted quote items</caption>
                  <thead><tr><th>Product</th><th>Qty</th><th>Unit price</th><th>Net</th></tr></thead>
                  <tbody>{request.data.reviewLines.map((line, index) => (
                    <tr key={index}><td>{String(line?.name ?? '')}</td><td>{String(line?.quantity ?? '')}</td>
                      <td>{String(line?.unitPrice ?? '')}</td><td>{String(line?.total ?? '')}</td></tr>
                  ))}</tbody>
                </table>
              )}

              <section>
                <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                  Approval steps
                </h3>
                <ol className="space-y-4">
                  {levels.map((order) => {
                    const levelSteps = steps.filter((s) => s.order === order);
                    const q = levelSteps[0];
                    const quorumLabel =
                      q?.quorumMode === 'ANY'
                        ? 'Any one approver'
                        : q?.quorumMode === 'N_OF_M'
                          ? `${q.quorumSize ?? 1} of ${levelSteps.length}`
                          : 'All approvers';
                    return (
                      <li key={order} className="rounded-lg border border-outline-variant p-3">
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-sm font-bold text-on-surface">Level {order + 1}</span>
                          <span className="rounded bg-surface-container-high px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-on-surface-variant">
                            {quorumLabel}
                          </span>
                        </div>
                        <div className="space-y-2">
                          {levelSteps.map((step: ApprovalStep) => (
                            <div key={step.id} className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="truncate text-sm font-medium text-on-surface">
                                  {person(step.approverId)}
                                  {step.approverId === currentUserId ? (
                                    <span className="ml-1 text-[10px] font-bold text-[#4f46e5]">(you)</span>
                                  ) : null}
                                </p>
                                {step.comment ? (
                                  <p className="mt-0.5 text-xs text-on-surface-variant">“{step.comment}”</p>
                                ) : null}
                                {step.actionedAt ? (
                                  <p className="mt-0.5 text-[11px] text-on-surface-variant">
                                    {formatWhen(step.actionedAt)}
                                  </p>
                                ) : null}
                              </div>
                              <span
                                className={cn(
                                  'shrink-0 rounded px-2 py-0.5 text-[10px] font-bold ring-1',
                                  stepTone(step.status)
                                )}
                              >
                                {step.status}
                              </span>
                            </div>
                          ))}
                        </div>
                      </li>
                    );
                  })}
                  {levels.length === 0 ? (
                    <li className="rounded-lg border border-dashed border-outline-variant p-3 text-sm text-on-surface-variant">
                      No steps recorded for this request.
                    </li>
                  ) : null}
                </ol>
              </section>

              {(canDecide || canCancel) && (
                <section className="space-y-3 rounded-lg border border-outline-variant bg-surface-container-low p-4">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-on-surface-variant">
                    Take action
                  </h3>
                  {canDecide ? (
                    <>
                      {missingReview && <p role="alert" className="text-sm text-error">
                        This revision lacks customer, item or tax details. Ask the seller to resubmit before approving.
                      </p>}
                      <textarea
                        value={comment}
                        onChange={(e) => setComment(e.target.value)}
                        rows={2}
                        placeholder="Comment (required to reject)"
                        className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/30"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={doApprove}
                          disabled={acting || missingReview}
                          className="flex-1 rounded-lg bg-success px-3 py-2 text-sm font-bold text-white transition hover:bg-success disabled:opacity-50"
                        >
                          <CheckCircle2 className="mr-1 inline h-4 w-4" /> Approve
                        </button>
                        <button
                          type="button"
                          onClick={doReject}
                          disabled={acting}
                          className="flex-1 rounded-lg border border-error/30 bg-surface px-3 py-2 text-sm font-bold text-error transition hover:bg-error-container disabled:opacity-50"
                        >
                          <XCircle className="mr-1 inline h-4 w-4" /> Reject
                        </button>
                      </div>
                      {hasPermission('approvals:delegate') && !myPendingStep?.delegatedFrom && <div className="flex gap-2">
                        <select aria-label="Delegate for one day" value={delegateTo} onChange={e => setDelegateTo(e.target.value)}
                          className="h-9 flex-1 rounded-lg border border-outline-variant px-3 text-sm">
                          <option value="">Delegate for one day</option>
                          {eligible.filter(u => u.id !== request.requestedBy && u.id !== currentUserId &&
                            u.id !== request.data?.ownerId && !steps.some(step => step.approverId === u.id))
                            .map(u => <option key={u.id} value={u.id}>{u.firstName} {u.lastName}</option>)}
                        </select>
                        <button
                          type="button"
                          onClick={doDelegate}
                          disabled={acting || !delegateTo}
                          className="rounded-lg border border-primary/40 bg-surface px-3 py-2 text-sm font-bold text-primary transition hover:bg-primary-container disabled:opacity-50"
                        >
                          <UserCog className="mr-1 inline h-4 w-4" /> Delegate
                        </button>
                      </div>}
                    </>
                  ) : null}
                  {canCancel ? (
                    <button
                      type="button"
                      onClick={doCancel}
                      disabled={acting}
                      className="w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm font-bold text-on-surface-variant transition hover:bg-surface-container-high disabled:opacity-50"
                    >
                      Cancel request
                    </button>
                  ) : null}
                  {error ? <p className="text-xs font-semibold text-error">{error}</p> : null}
                  {acting ? (
                    <p className="flex items-center gap-1.5 text-xs text-on-surface-variant">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Submitting…
                    </p>
                  ) : null}
                </section>
              )}

              {!canDecide && !canCancel ? (
                <p className="flex items-center gap-1.5 rounded-lg bg-surface-container-low p-3 text-xs text-on-surface-variant">
                  <Clock3 className="h-4 w-4" />
                  {request.status === 'PENDING'
                    ? 'This request is awaiting another approver.'
                    : `This request is ${request.status.toLowerCase()} — no actions available.`}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[11px] font-bold uppercase tracking-wide text-on-surface-variant">{label}</dt>
      <dd className="mt-0.5 truncate font-medium text-on-surface">{value}</dd>
    </div>
  );
}
