import { useContext } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useQuery } from '@tanstack/react-query';
import type { Activity, PaginatedResult } from '@nexus/shared-types';
import { collectPages } from '@/lib/collect-pages';
import type { DeskLead } from '@/hooks/use-leads';
import { completeQueue, type ApprovalListResult, type ApprovalRequest } from '@/hooks/use-approvals';
import { pending } from './sales-model';
import { useActivities } from '@/hooks/use-activities';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import type { OutreachTarget } from '@/components/crm/OutreachActions';
import { stepTitle, useDueSteps, type DueStep } from '@/components/cadences/DueStepsQueue';

interface Meeting { id: string; activityId?: string; dealId?: string; summary: string | null; startAt: string | null; eventType?: string }
interface Reply {
  threadId: string; subject: string; snippet: string; from: string; unreadFrom?: string | null;
  sentAt: string; isRead: boolean; dealId?: string; contactId?: string;
}
export interface AgendaItem {
  kind: 'meeting' | 'step' | 'reply' | 'call' | 'lead' | 'approval' | 'deal';
  priority?: string;
  approvalId?: string;
  id: string; title: string; detail?: string; at: string; target: OutreachTarget; href: string; step?: DueStep;
}

export const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
export const localDay = (date: Date) => localDate.format(date);
export const dueDay = (task: Activity) => !task.dueDate ? '' : task.dueDate.length === 10 ? task.dueDate : localDay(new Date(task.dueDate));

// The service queue includes future steps. Only surface work the current
// reviewer can act on now, including escalations and returned delegations.
function actionable(request: ApprovalRequest, userId: string, now: Date) {
  if (!['PENDING', 'ESCALATED'].includes(request.status) || request.requestedBy === userId) return false;
  const steps = request.steps ?? [];
  if (['quote', 'quote.discount_request'].includes(request.module) &&
      (request.data?.ownerId === userId || steps.some(s => s.status === 'APPROVED' && s.approverId === userId))) return false;
  const pendingSteps = steps.filter(s => s.status === 'PENDING');
  const current = Math.min(...pendingSteps.map(s => s.order));
  return pendingSteps.some(step => {
    if (step.order !== current) return false;
    if (!step.delegatedUntil) return step.approverId === userId;
    const expiry = Date.parse(step.delegatedUntil);
    return Number.isFinite(expiry) && (expiry <= now.getTime() ? step.delegatedFrom : step.approverId) === userId;
  });
}

export function useDayAgenda(userId: string, tasks: Activity[], now: Date) {
  const ar = useContext(NavigationLocale) === 'ar';
  const today = localDay(now);
  const start = new Date(today + 'T00:00:00').toISOString();
  const end = new Date(today + 'T23:59:59.999').toISOString();
  const tenant = useAuthStore(s => s.tenantId);
  const canReadLeads = useAuthStore(s => s.hasPermission('leads:read'));
  const canReview = useAuthStore(s => s.hasPermission('approvals:read') && s.hasPermission('approvals:decide'));
  const calls = useActivities({ ownerId: userId, type: 'CALL', status: 'OPEN', limit: 100 }, { allPages: true });
  const leads = useQuery({
    queryKey: ['leads', 'list', 'my-day', tenant, userId],
    enabled: canReadLeads, retry: 1, refetchInterval: 60_000,
    queryFn: ({ signal }) => collectPages(page => apiClients.leads.get<PaginatedResult<DeskLead>>('/leads', {
      params: { queue: 'overdue', ownerId: userId, page, limit: 100 }, signal,
    }), signal),
  });
  const approvals = useQuery({
    queryKey: ['approvals', 'my-day', tenant, userId],
    enabled: canReview, retry: 1, refetchInterval: 60_000,
    queryFn: ({ signal }) => completeQueue(page => apiClients.workflow.get<ApprovalListResult>('/approval/requests/mine', {
      params: { page, limit: 100 }, signal,
    })),
  });
  const calendarAccess = useAuthStore(s => s.hasPermission('integrations:read'));
  const calendar = useQuery({
    queryKey: ['calendar-events', userId, today],
    queryFn: () => apiClients.integration.get<Meeting[]>('/integrations/calendar/events', { params: { start, end } }),
    enabled: calendarAccess, retry: 1,
  });
  const crm = useActivities({ ownerId: userId, type: 'MEETING', dueAfter: start, dueBefore: end, calendar: true, limit: 100 }, { allPages: true });
  const due = useDueSteps(userId, tasks, now);
  const token = useAuthStore(s => s.accessToken);
  const headers = { 'x-user-id': userId, ...(token ? { authorization: 'Bearer ' + token } : {}) };
  const connection = useQuery({
    queryKey: ['email-connection', userId],
    queryFn: async () => {
      const res = await fetch('/api/email/connection', { headers });
      if (!res.ok) throw new Error('Mailbox lookup unavailable');
      return res.json() as Promise<{ connected: boolean }>;
    },
    retry: 1,
  });
  const inbox = useQuery({
    queryKey: ['inbox', userId, ''],
    queryFn: async () => {
      const res = await fetch('/api/email/inbox', { headers });
      if (!res.ok) throw new Error('Unable to load messages');
      return res.json() as Promise<Reply[]>;
    },
    enabled: !!connection.data?.connected, refetchInterval: 60_000, retry: 1,
  });

  const meetings = new Map<string, AgendaItem>();
  for (const m of calendarAccess && !calendar.isError ? calendar.data ?? [] : []) {
    if ((m.eventType && m.eventType !== 'meeting') || !m.startAt || localDay(new Date(m.startAt)) !== today) continue;
    const key = m.activityId || m.id;
    meetings.set(key, { kind: 'meeting', id: 'meeting-' + key, title: m.summary || 'Meeting', at: m.startAt, target: { dealId: m.dealId }, href: '/calendar' });
  }
  for (const m of crm.isError ? [] : crm.data?.data ?? []) {
    const at = m.startDate || m.dueDate;
    if (m.type !== 'MEETING') continue;
    if (m.ownerId !== userId || !pending(m) || !at || localDay(new Date(at)) !== today) {
      meetings.delete(m.id);
      continue;
    }
    meetings.set(m.id, { kind: 'meeting', id: 'meeting-' + m.id, title: m.subject, at, detail: m.description || undefined, target: m, href: '/calendar' });
  }
  const steps: AgendaItem[] = (due.query.isError ? [] : due.items).map(step => ({
    kind: 'step',
    id: 'step-' + step.id, title: stepTitle(step), at: step.scheduledAt, detail: step.sequence, href: '/cadences', target: {}, step,
  }));
  const replies: AgendaItem[] = !connection.isError && !inbox.isError && connection.data?.connected ? (inbox.data ?? []).filter(t => !t.isRead && t.unreadFrom !== null).map(t => {
    const from = t.unreadFrom || t.from || '';
    return {
      kind: 'reply', id: 'reply-' + t.threadId, title: t.subject || '(No subject)', detail: [from, t.snippet].filter(Boolean).join(' · '),
      at: t.sentAt, href: '/inbox', target: { contactId: t.contactId, dealId: t.dealId, threadId: t.threadId,
        email: from.match(/<([^>]+)>/)?.[1] || from, emailSubject: /^re:/i.test(t.subject) ? t.subject : 'Re: ' + t.subject },
    };
  }) : [];
  const plannedCalls: AgendaItem[] = (calls.isError ? [] : calls.data?.data ?? [])
    .filter(a => a.ownerId === userId && a.type === 'CALL' && pending(a))
    .map(a => ({ kind: 'call', id: 'call-' + a.id, title: a.subject, detail: a.description || undefined,
      priority: a.priority, at: a.startDate || a.dueDate || '', target: a,
      href: a.leadId ? '/leads/' + a.leadId : a.contactId ? '/contacts/' + a.contactId : a.dealId ? '/deals/' + a.dealId : '/calendar' }));
  const touches: AgendaItem[] = (canReadLeads && !leads.isError ? leads.data?.data ?? [] : [])
    .filter(l => l.ownerId === userId && !l.firstTouchComplete && !l.convertedAt && !['UNQUALIFIED','CONVERTED'].includes(l.status))
    .map(l => ({ kind: 'lead', id: 'lead-' + l.id, title: [l.firstName, l.lastName].filter(Boolean).join(' ') || l.company || l.id,
      detail: l.company || undefined, at: l.firstTouchDueAt || '', priority: 'HIGH', target: { leadId: l.id }, href: '/leads/' + l.id }));
  const decisions: AgendaItem[] = (canReview && !approvals.isError && !approvals.isPlaceholderData ? approvals.data?.data ?? [] : [])
    .filter(a => tenant && a.tenantId === tenant && actionable(a, userId, now))
    .map(a => {
      const escalated = a.status === 'ESCALATED';
      const subject = a.module === 'quote.discount_request' ? (ar ? 'طلب خصم' : 'Discount request')
        : a.module === 'quote' ? (ar ? 'عرض سعر' : 'Quote') : a.module;
      const labels = [a.data?.customerName, a.data?.quoteNumber || a.data?.quoteName]
        .filter((label): label is string => typeof label === 'string' && !!label.trim() && label !== a.recordId);
      return {
        kind: 'approval', id: 'approval-' + a.id,
        title: [escalated && (ar ? 'طلب مُصعّد' : 'Escalated'), a.policy?.name || subject, ...labels].filter(Boolean).join(' · '),
        priority: escalated ? 'URGENT' : undefined, at: a.createdAt, target: {}, href: '/approvals', approvalId: a.id,
      };
    });
  return [
    { name: 'Calls', items: plannedCalls, retry: () => void calls.refetch(), loading: calls.isLoading, error: calls.isError },
    ...(canReadLeads ? [{ name: 'Leads', items: touches, retry: () => void leads.refetch(), loading: leads.isLoading, error: leads.isError }] : []),
    ...(canReview ? [{ name: 'Approvals', items: decisions, retry: () => void approvals.refetch(), loading: approvals.isLoading, error: approvals.isError }] : []),
    { name: 'Today’s meetings', refreshed: Math.max(calendar.dataUpdatedAt, crm.dataUpdatedAt),
      retry: () => { if (calendarAccess) void calendar.refetch(); void crm.refetch(); }, items: [...meetings.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
      loading: calendar.isLoading || crm.isLoading, error: calendar.isError || crm.isError, empty: 'No meetings scheduled.' },
    { name: 'Due cadence steps', refreshed: due.query.dataUpdatedAt, retry: () => void due.query.refetch(), items: steps, loading: due.query.isLoading, error: due.query.isError, empty: 'No steps due.' },
    { name: 'Unread inbox replies', refreshed: inbox.dataUpdatedAt || connection.dataUpdatedAt,
      retry: () => !connection.isError && connection.data?.connected ? void inbox.refetch() : void connection.refetch(), items: replies, loading: connection.isLoading || inbox.isLoading, error: connection.isError || inbox.isError,
      empty: connection.data?.connected ? 'No unread replies.' : 'Inbox disconnected.' },
  ];
}
