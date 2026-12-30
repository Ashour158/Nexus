'use client';

import { ParticipantPicker, participantList, validParticipants } from '@/components/crm/ParticipantPicker';
import { useWorkspaceDate } from '@/hooks/use-workspace-date';

import { RecordPicker } from '@/components/crm/record-picker';

import Link from 'next/link';
import { useActivities } from '@/hooks/use-activities';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { Modal } from '@/components/ui/modal';
import { CalendarDays } from 'lucide-react';
import {
  CRMCard,
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
  CRMSidePanel,
  CRMStatusBadge,
} from '@/components/ui/crm';

type EventType = 'meeting' | 'task' | 'call' | 'deadline';

type CalendarEvent = {
  id: string;
  activityId: string;
  provider: string;
  externalId: string;
  syncedAt: string;
  startAt: string; endAt: string; summary: string; dealId?: string; eventType?: EventType;
};

const TYPE_COLORS: Record<EventType, string> = {
  meeting: 'bg-primary-container text-on-primary-container',
  task: 'bg-warning-container text-on-warning-container',
  call: 'bg-success-container text-on-success-container',
  deadline: 'bg-error-container text-on-error-container',
};

export default function CalendarPage() {
  const {display, time, dayKey} = useWorkspaceDate();
  const [anchor, setAnchor] = useState('');
  const day = anchor || dayKey(Date.now());
  const qc = useQueryClient();
  const [view, setView] = useState<'day' | 'week' | 'month'>('week');
  const [resolving,setResolving] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [selected, setSelected] = useState<CalendarEvent | null>(null);
  const [form, setForm] = useState({ title: '', type: 'meeting' as EventType, date: '', time: '', duration: 30, attendees: '', deal: '', joinLink: '', notes: '', reminder: '15 min' });

  const events = useQuery({
    queryKey: ['calendar-events'],
    queryFn: () => apiClients.integration.get<CalendarEvent[]>('/integrations/calendar/events'),
  });

  const hasPermission = useAuthStore(s => s.hasPermission);
  const connection = useQuery({
    queryKey: ['personal-calendar-status'],
    queryFn: () => apiClients.integration.get<{ enabled: boolean; providers: string[] }>('/integrations/calendar/status'),
  });
  const linked = Boolean(connection.data?.providers.length);
  const manage = hasPermission('integrations:manage');

  const sync = useMutation({
    mutationFn: () => apiClients.integration.post('/integrations/calendar/sync', {}),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ['calendar-events'] }),
  });

  const create = useMutation({
    mutationFn: () => {
      const start = new Date(`${form.date}T${form.time}:00`);
      const end = new Date(start.getTime() + form.duration * 60_000);
      // The form collects attendees, deal, join link, notes, reminder and type,
      // but only title/start/end were ever sent — the rest were silently
      // discarded on submit, so a user filled in six fields that went nowhere.
      // The API already accepts description/location/videoLink/attendees; they
      // just were not being passed.
      const addresses = participantList(form.attendees);
      if (!validParticipants(addresses)) throw new Error('Check the attendee email addresses.');
      const attendees = addresses.map(email => ({ email }));

      return apiClients.integration.post('/integrations/calendar/events', {
        activityId: crypto.randomUUID(),
        summary: form.title,
        start: start.toISOString(),
        end: end.toISOString(),
        description: form.notes.trim(), dealId: form.deal.trim() || undefined, eventType: form.type,
        reminderMinutes: form.reminder === '15 min' ? 15 : form.reminder === '1 hour' ? 60 : 1440,
        ...(form.joinLink.trim() ? { videoLink: form.joinLink.trim() } : {}),
        ...(attendees.length ? { attendees } : {}),
      });
    },
    onSuccess: async () => {
      setShowCreate(false);
      setForm(prev=>({...prev, attendees:'',title:'',notes:'',deal:'',joinLink:''}));
      await qc.invalidateQueries({ queryKey: ['calendar-events'] });
    },
  });

  const start = new Date(day+'T00:00:00Z');
  if (view === 'week') start.setUTCDate(start.getUTCDate() - (start.getUTCDay()+6)%7);
  if (view === 'month') start.setUTCDate(1);
  function move(direction:number) {
    const next = new Date(start);
    if (view === 'month') next.setUTCMonth(next.getUTCMonth()+direction);
    else next.setUTCDate(next.getUTCDate()+direction*(view === 'week' ? 7 : 1));
    return next.toISOString().slice(0,10);
  }
  const first = start.toISOString().slice(0,10);
  const after = move(1);
  const dayMs = 86400000;
  // Fetch a buffer around midnight. The final window is the user's local day.
  const activities = useActivities({
    limit:100, dueAfter:new Date(start.getTime()-dayMs).toISOString(),
    dueBefore:new Date(Date.parse(after)+dayMs).toISOString(),
  }, { enabled:hasPermission('activities:read'), allPages:true });
  const local:CalendarEvent[] = (activities.data?.data ?? []).flatMap(row => {
    if (!row.dueDate || row.status === 'CANCELLED') return [];
    const eventType:EventType = row.type === 'MEETING' ? 'meeting' : row.type === 'CALL' ? 'call' : 'task';
    return [{id:'crm-'+row.id, activityId:row.id, provider:'CRM', externalId:'',syncedAt:'',
      startAt:row.dueDate,endAt:row.dueDate,summary:row.subject,eventType}];
  });
  const represented = new Set(local.map(row=>row.activityId));
  const list = [...local,...(events.data ?? []).filter(row=>!represented.has(row.activityId))]
    .filter(row=>Number.isFinite(Date.parse(row.startAt))).sort((a,b)=>Date.parse(a.startAt)-Date.parse(b.startAt));
  const g = new Map<string,CalendarEvent[]>();
  for (const row of list) {
    const key = dayKey(new Date(row.startAt));
    if (key >= first && key < after) g.set(key, [...(g.get(key) ?? []), row]);
  }
  const grouped = Array.from(g.entries());

  const latestSync = Math.max(0, ...(events.data ?? []).map(e => Date.parse(e.syncedAt)));
  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={CalendarDays}
        title="Calendar"
        description={`${view} view`}
        actions={<>
          <select value={view} onChange={(e) => setView(e.target.value as 'day' | 'week' | 'month')} className="rounded border border-outline-variant px-2 py-2 text-sm">
            <option value="day">Day</option><option value="week">Week</option><option value="month">Month</option>
          </select>
          <button disabled={!linked || !(manage || hasPermission("activities:create"))} onClick={() => setShowCreate(true)} className="rounded bg-primary px-3 py-2 text-sm font-medium text-on-primary">Create event</button>
        </>}
      />

      {events.isError && <p role="alert">Calendar events could not be loaded.</p>}
      {sync.isError && <p role="alert">Sync failed. Check your calendar connection.</p>}
      <CRMCard>
        <div className="mb-3 flex items-center justify-between rounded bg-surface-container-low p-3 text-sm">
          <div>
            <span className="font-medium">Calendar sync</span>{' '}
            {connection.isError ? (
              <CRMStatusBadge tone="amber">Status unavailable</CRMStatusBadge>
            ) : !connection.data ? (
              <CRMStatusBadge tone="slate">Checking…</CRMStatusBadge>
            ) : !connection.data.enabled ? (
              <CRMStatusBadge tone="slate">External sync disabled</CRMStatusBadge>
            ) : linked ? (
              <CRMStatusBadge tone="emerald">Connected</CRMStatusBadge>
            ) : (
              <CRMStatusBadge tone="amber">Not connected</CRMStatusBadge>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-on-surface-variant">Last synced: {latestSync ? display(new Date(latestSync)) : 'Never'}</span>
            <button onClick={() => sync.mutate()} className="rounded border border-outline-variant px-2 py-1" disabled={!linked || sync.isPending || !(manage || hasPermission('activities:update'))}>Sync</button>
            {hasPermission('integrations:read') && <Link href="/settings/integrations" className="rounded border border-outline-variant px-2 py-1">Integrations</Link>}
          </div>
        </div>
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <button onClick={()=>setAnchor(move(-1))}>Previous {view}</button>
          <button className="underline" onClick={()=>setAnchor('')}>Today</button>
          <button onClick={()=>setAnchor(move(1))}>Next {view}</button>
          <strong>{first} – {new Date(Date.parse(after)-dayMs).toISOString().slice(0,10)}</strong>
        </div>
        {activities.isError && <p role="alert">CRM activities could not be loaded.</p>}
        <div className="grid gap-3 md:grid-cols-2">
          {grouped.map(([date, list]) => (
            <div key={date} className="rounded border border-outline-variant p-3">
              <p className="text-sm font-semibold text-on-surface">{date}</p>
              <div className="mt-2 space-y-2">
                {list.map((event) => (
                  <button key={event.id} onClick={() => setSelected(event)} className="w-full rounded border border-outline-variant p-2 text-start hover:bg-surface-container-low">
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-medium">{time(new Date(event.startAt))} · {event.summary || 'Meeting'}</p>
                      <span className={`rounded px-2 py-0.5 text-xs ${TYPE_COLORS[event.eventType ?? 'meeting']}`}>{event.provider}</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ))}
          {!activities.isError && grouped.length === 0 ? (
            events.isLoading || activities.isLoading ? (
              <p className="text-sm text-on-surface-variant">Loading...</p>
            ) : (
              <CRMEmptyState
                icon={CalendarDays}
                title="Nothing scheduled"
                description="No meetings or tasks scheduled for this period"
                action={<Link href="/tasks">Open tasks</Link>}
              />
            )
          ) : null}
        </div>
      </CRMCard>

      {selected ? (
        <CRMSidePanel title="Event details">
          <p className="mt-2 text-sm">{selected.summary}</p>
          <p>{display(selected.startAt)}{selected.provider !== 'CRM' && ' – ' + display(selected.endAt)}</p>
          {selected.dealId && <Link href={'/deals/' + encodeURIComponent(selected.dealId)} className="underline">Open linked deal</Link>}
          <p className="text-sm text-on-surface-variant">Provider: {selected.provider}</p>
          {selected.provider === 'CRM' ? <Link href={selected.eventType === 'task' ? '/tasks' : '/activities'}>Open CRM activities</Link>
            : <p className="text-sm text-on-surface-variant">Synced: {display(selected.syncedAt)}</p>}
        </CRMSidePanel>
      ) : null}

      <Modal open={showCreate} onClose={() => setShowCreate(false)} title="Create event" size="xl">
        <div className="mt-1 grid gap-2 md:grid-cols-2">
              <input value={form.title} onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))} placeholder="Title" className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <select value={form.type} onChange={(e) => setForm((p) => ({ ...p, type: e.target.value as EventType }))} className="rounded border border-outline-variant px-3 py-2 text-sm"><option value="meeting">Meeting</option><option value="task">Task</option><option value="call">Call</option><option value="deadline">Deadline</option></select>
              <input type="date" value={form.date} onChange={(e) => setForm((p) => ({ ...p, date: e.target.value }))} className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <input type="time" value={form.time} onChange={(e) => setForm((p) => ({ ...p, time: e.target.value }))} className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <input type="number" value={form.duration} onChange={(e) => setForm((p) => ({ ...p, duration: Number(e.target.value || 30) }))} placeholder="Duration" className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <ParticipantPicker onBusy={setResolving} value={form.attendees} change={attendees=>setForm(prev=>({...prev,attendees}))}/>
              <RecordPicker field="dealId" value={form.deal} onChange={deal => setForm(p => ({ ...p, deal }))} />
              <input value={form.joinLink} onChange={(e) => setForm((p) => ({ ...p, joinLink: e.target.value }))} placeholder="Video link" className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <select value={form.reminder} onChange={(e) => setForm((p) => ({ ...p, reminder: e.target.value }))} className="rounded border border-outline-variant px-3 py-2 text-sm"><option>15 min</option><option>1 hour</option><option>1 day</option></select>
              <textarea value={form.notes} onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))} rows={3} placeholder="Agenda visible to attendees" className="rounded border border-outline-variant px-3 py-2 text-sm md:col-span-2" />
        </div>
        {create.error && <p role="alert">{create.error.message}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={() => setShowCreate(false)} className="rounded border border-outline-variant px-4 py-2 text-sm text-on-surface">Cancel</button>
          <button type="button" onClick={() => create.mutate()} disabled={resolving || !form.title || !form.date || !form.time || form.duration <= 0 || !validParticipants(participantList(form.attendees)) || create.isPending} className="rounded bg-primary px-4 py-2 text-sm text-on-primary disabled:opacity-50">Save event</button>
        </div>
      </Modal>
    </CRMModuleShell>
  );
}
