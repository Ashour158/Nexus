import { useQuery } from '@tanstack/react-query';
import type { Activity } from '@nexus/shared-types';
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
interface AgendaItem {
  id: string; title: string; detail?: string; at: string; target: OutreachTarget; href: string; step?: DueStep;
}

export const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
export const localDay = (date: Date) => localDate.format(date);
export const dueDay = (task: Activity) => !task.dueDate ? '' : task.dueDate.length === 10 ? task.dueDate : localDay(new Date(task.dueDate));

export function useDayAgenda(userId: string, tasks: Activity[], now: Date) {
  const today = localDay(now);
  const start = new Date(today + 'T00:00:00').toISOString();
  const end = new Date(today + 'T23:59:59.999').toISOString();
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
  for (const m of calendar.data ?? []) {
    if ((m.eventType && m.eventType !== 'meeting') || !m.startAt || localDay(new Date(m.startAt)) !== today) continue;
    const key = m.activityId || m.id;
    meetings.set(key, { id: 'meeting-' + key, title: m.summary || 'Meeting', at: m.startAt, target: { dealId: m.dealId }, href: '/calendar' });
  }
  for (const m of crm.data?.data ?? []) {
    const at = m.startDate || m.dueDate;
    if (m.type !== 'MEETING' || m.ownerId !== userId || !at || localDay(new Date(at)) !== today || m.status === 'CANCELLED') continue;
    meetings.set(m.id, { id: 'meeting-' + m.id, title: m.subject, at, detail: m.description || undefined, target: m, href: '/calendar' });
  }
  const steps: AgendaItem[] = due.items.map(step => ({
    id: 'step-' + step.id, title: stepTitle(step), at: step.scheduledAt, detail: step.sequence, href: '/cadences', target: {}, step,
  }));
  const replies: AgendaItem[] = connection.data?.connected ? (inbox.data ?? []).filter(t => !t.isRead && t.unreadFrom !== null).map(t => {
    const from = t.unreadFrom || t.from || '';
    return {
      id: 'reply-' + t.threadId, title: t.subject || '(No subject)', detail: [from, t.snippet].filter(Boolean).join(' · '),
      at: t.sentAt, href: '/inbox', target: { contactId: t.contactId, dealId: t.dealId, threadId: t.threadId,
        email: from.match(/<([^>]+)>/)?.[1] || from, emailSubject: /^re:/i.test(t.subject) ? t.subject : 'Re: ' + t.subject },
    };
  }) : [];
  return [
    { name: 'Today’s meetings', refreshed: Math.max(calendar.dataUpdatedAt, crm.dataUpdatedAt),
      retry: () => { if (calendarAccess) void calendar.refetch(); void crm.refetch(); }, items: [...meetings.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
      loading: calendar.isLoading || crm.isLoading, error: calendar.isError || crm.isError, empty: 'No meetings scheduled.' },
    { name: 'Due cadence steps', refreshed: due.query.dataUpdatedAt, retry: () => void due.query.refetch(), items: steps, loading: due.query.isLoading, error: due.query.isError, empty: 'No steps due.' },
    { name: 'Unread inbox replies', refreshed: inbox.dataUpdatedAt || connection.dataUpdatedAt,
      retry: () => !connection.isError && connection.data?.connected ? void inbox.refetch() : void connection.refetch(), items: replies, loading: connection.isLoading || inbox.isLoading, error: connection.isError || inbox.isError,
      empty: connection.data?.connected ? 'No unread replies.' : 'Inbox disconnected.' },
  ];
}
