import type { ApiClient } from '../api';
import { approvalKind, date, fields, human, money, record, recordPath, text, type Detail, type Row } from './model';

export type Decision = 'approve' | 'reject';

function steps(row: Row) {
  return Array.isArray(row.steps) ? row.steps.map(fields) : [];
}

/** "Mine" includes pending assignments at later levels as well as today's decisions. */
export function blocked(row: Row, userId: string): string | null {
  if (!approvalKind(row) || row.status !== 'PENDING') return 'This request is no longer pending.';
  if (row.requestedBy === userId) return 'Another reviewer must decide your own request.';
  const pending = steps(row).filter(step => step.status === 'PENDING');
  const mine = pending.filter(step => step.approverId === userId && typeof step.order === 'number')
    .sort((a, b) => Number(a.order) - Number(b.order))[0];
  if (!userId || !mine) return 'This request is no longer assigned to you.';
  if (pending.some(step => Number(step.order) < Number(mine.order))) return 'Waiting for an earlier reviewer.';
  return null;
}

export function approvalTitle(row: Row) {
  const data = fields(row.data);
  return text(data.quoteNumber) || text(data.accountName) || text(data.accountId) || text(row.recordId);
}

function percent(value: unknown) {
  return text(value) && text(value) + '%';
}

export function approvalValue(row: Row) {
  const data = fields(row.data);
  const exposure = fields(data.exposureSnapshot);
  switch (approvalKind(row)) {
    case 'Credit': return money(exposure.requestedAmount, exposure.currency);
    case 'Discount': return percent(data.requestedDiscountPercent);
    default: return money(data.amount, data.currency);
  }
}

export function approvalReason(row: Row) {
  const data = fields(row.data);
  return text(data.reasonLabel) || human(data.reasonCode) || human(data.reason);
}

export function approvalDetails(row: Row): Detail[] {
  const data = fields(row.data);
  const exposure = fields(data.exposureSnapshot);
  const details: Detail[] = [
    ['Reason', approvalReason(row)], ['Notes', text(data.reasonNotes)],
    ['Account', text(data.accountName) || text(data.accountId)],
    ['Current discount', percent(data.currentDiscountPercent)],
    ['Requested discount', percent(data.requestedDiscountPercent)],
    ['Discount amount', money(data.requestedDiscountAmount, data.currency)],
    ['Quote subtotal', money(data.subtotal, data.currency)],
    ['Quote total', money(data.amount, data.currency)],
    ['Requested amount', money(exposure.requestedAmount, exposure.currency)],
    ['Projected exposure', money(exposure.projectedExposure, exposure.currency)],
    ['Credit limit', money(exposure.creditLimit, exposure.currency)],
    ['Open receivables', money(exposure.openArBalance, exposure.currency)],
    ['Overdue', money(exposure.overdueAmount, exposure.currency)],
    ['Pending orders', money(exposure.pendingOrdersBalance, exposure.currency)],
    ['Invoice', text(exposure.invoiceId)], ['Requested by', text(row.requestedBy)],
    ['Submitted', date(row.createdAt, true)], ['Policy', text(fields(row.policy).name)],
  ];
  return details.filter(([, value]) => value.length > 0);
}

/** Recheck the exact request before posting. Never retry an uncertain decision
 * automatically, since another reviewer or the first attempt may have resolved it. */
export async function decide(
  api: ApiClient, reviewed: Row, userId: string, action: Decision, note: string,
) {
  const comment = note.trim();
  if (action === 'reject' && !comment) throw new Error('A reason is required.');
  const path = recordPath('approvals', reviewed.id);
  const fresh = record(await api.get<unknown>(path), reviewed.id);
  if (blocked(fresh, userId) || fresh.updatedAt !== reviewed.updatedAt || fresh.module !== reviewed.module ||
      fresh.recordId !== reviewed.recordId || fresh.tenantId !== reviewed.tenantId ||
      JSON.stringify(fresh.data) !== JSON.stringify(reviewed.data)) throw new Error('Review the updated request.');
  const result = record(await api.post<unknown>(path + '/' + action, comment ? { comment } : {}), reviewed.id);
  if (result.tenantId !== reviewed.tenantId || result.recordId !== reviewed.recordId || result.module !== reviewed.module) {
    throw new Error('Unexpected decision response.');
  }
  const vote = action === 'approve' ? 'APPROVED' : 'REJECTED';
  const previous = steps(fresh).find(step => step.approverId === userId && step.status === 'PENDING');
  if (!previous?.id || !steps(result).some(step => step.id === previous.id && step.approverId === userId && step.status === vote)) {
    throw new Error('Decision has not been confirmed.');
  }
  if (result.status === 'PENDING') return 'Your decision was recorded. Other reviews are pending.';
  if (result.status === 'APPROVED') return 'Request approved.';
  if (result.status === 'REJECTED') return 'Request rejected.';
  throw new Error('Review the latest decision.');
}
