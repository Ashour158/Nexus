'use client';

import { RecordPicker } from '@/components/crm/record-picker';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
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
  useEffect(() => {
    document.getElementById('hour-8')?.scrollIntoView({ block: 'start' });
  }, []);

  const qc = useQueryClient();
  const [view, setView] = useState<'day' | 'week' | 'month'>('week');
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
      const attendees = form.attendees
        .split(/[,;]/)
        .map((email) => email.trim())
        .filter(Boolean)
        .map((email) => ({ email }));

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
      await qc.invalidateQueries({ queryKey: ['calendar-events'] });
    },
  });

  const grouped = useMemo(() => {
    const list = events.data ?? [];
    const g = new Map<string, CalendarEvent[]>();
    for (const e of list) {
      if (!e.startAt) continue;
      const key = new Date(e.startAt).toLocaleDateString(undefined, { dateStyle: 'full' });
      if (!g.has(key)) g.set(key, []);
      g.get(key)?.push(e);
    }
    return [...g.entries()];
  }, [events.data]);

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
            <span className="text-on-surface-variant">Last synced: {latestSync ? new Date(latestSync).toLocaleString() : 'Never'}</span>
            <button onClick={() => sync.mutate()} className="rounded border border-outline-variant px-2 py-1" disabled={!linked || sync.isPending || !(manage || hasPermission('activities:update'))}>Sync</button>
            {hasPermission('integrations:read') && <Link href="/settings/integrations" className="rounded border border-outline-variant px-2 py-1">Integrations</Link>}
          </div>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {grouped.map(([date, list]) => (
            <div key={date} className="rounded border border-outline-variant p-3">
              <p className="text-sm font-semibold text-on-surface">{date}</p>
              <div className="mt-2 space-y-2">
                {list.map((event) => (
                  <button key={event.id} onClick={() => setSelected(event)} className="w-full rounded border border-outline-variant p-2 text-start hover:bg-surface-container-low">
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-medium">{new Date(event.startAt).toLocaleTimeString(undefined, { timeStyle: 'short' })} · {event.summary || 'Meeting'}</p>
                      <span className={`rounded px-2 py-0.5 text-xs ${TYPE_COLORS[event.eventType ?? 'meeting']}`}>{event.provider}</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ))}
          {grouped.length === 0 ? (
            events.isLoading ? (
              <p className="text-sm text-on-surface-variant">Loading...</p>
            ) : (
              <CRMEmptyState
                icon={CalendarDays}
                title="Nothing scheduled"
                description="No meetings or tasks scheduled for this period"
                action={<button onClick={() => setShowCreate(true)}>+ Add Event</button>}
              />
            )
          ) : null}
        </div>
      </CRMCard>

      {view === 'week' ? (
        <CRMCard className="max-h-[420px] overflow-y-auto" title="Week working hours">
          <div className="space-y-0">
            {Array.from({ length: 24 }, (_, hour) => {
              const isWorkingHour = hour >= 8 && hour < 18;
              const label =
                hour === 0 ? '12 AM' : hour < 12 ? `${hour} AM` : hour === 12 ? '12 PM' : `${hour - 12} PM`;
              return (
                <div
                  key={hour}
                  id={`hour-${hour}`}
                  className={`grid grid-cols-[80px_1fr] items-center border-b border-outline-variant py-2 ${isWorkingHour ? 'bg-surface' : 'bg-surface-container-low/60'}`}
                >
                  <span className={`px-2 text-xs ${isWorkingHour ? 'text-on-surface-variant' : 'text-outline'}`}>{label}</span>
                  <div className="h-8 rounded border border-dashed border-outline-variant" />
                </div>
              );
            })}
          </div>
        </CRMCard>
      ) : null}

      {selected ? (
        <CRMSidePanel title="Event details">
          <p className="mt-2 text-sm">{selected.summary}</p>
          <p>{new Date(selected.startAt).toLocaleString()} – {new Date(selected.endAt).toLocaleString()}</p>
          {selected.dealId && <Link href={'/deals/' + encodeURIComponent(selected.dealId)} className="underline">Open linked deal</Link>}
          <p className="text-sm text-on-surface-variant">Provider: {selected.provider}</p>
          <p className="text-sm text-on-surface-variant">Synced: {new Date(selected.syncedAt).toLocaleString()}</p>
        </CRMSidePanel>
      ) : null}

      <Modal open={showCreate} onClose={() => setShowCreate(false)} title="Create event" size="xl">
        <div className="mt-1 grid gap-2 md:grid-cols-2">
              <input value={form.title} onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))} placeholder="Title" className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <select value={form.type} onChange={(e) => setForm((p) => ({ ...p, type: e.target.value as EventType }))} className="rounded border border-outline-variant px-3 py-2 text-sm"><option value="meeting">Meeting</option><option value="task">Task</option><option value="call">Call</option><option value="deadline">Deadline</option></select>
              <input type="date" value={form.date} onChange={(e) => setForm((p) => ({ ...p, date: e.target.value }))} className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <input type="time" value={form.time} onChange={(e) => setForm((p) => ({ ...p, time: e.target.value }))} className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <input type="number" value={form.duration} onChange={(e) => setForm((p) => ({ ...p, duration: Number(e.target.value || 30) }))} placeholder="Duration" className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <input value={form.attendees} onChange={(e) => setForm((p) => ({ ...p, attendees: e.target.value }))} placeholder="Attendees" className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <RecordPicker field="dealId" value={form.deal} onChange={deal => setForm(p => ({ ...p, deal }))} />
              <input value={form.joinLink} onChange={(e) => setForm((p) => ({ ...p, joinLink: e.target.value }))} placeholder="Video link" className="rounded border border-outline-variant px-3 py-2 text-sm" />
              <select value={form.reminder} onChange={(e) => setForm((p) => ({ ...p, reminder: e.target.value }))} className="rounded border border-outline-variant px-3 py-2 text-sm"><option>15 min</option><option>1 hour</option><option>1 day</option></select>
              <textarea value={form.notes} onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))} rows={3} placeholder="Agenda visible to attendees" className="rounded border border-outline-variant px-3 py-2 text-sm md:col-span-2" />
        </div>
        {create.error && <p role="alert">{create.error.message}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={() => setShowCreate(false)} className="rounded border border-outline-variant px-4 py-2 text-sm text-on-surface">Cancel</button>
          <button type="button" onClick={() => create.mutate()} disabled={!form.title || !form.date || !form.time || form.duration <= 0 || create.isPending} className="rounded bg-primary px-4 py-2 text-sm text-on-primary disabled:opacity-50">Save event</button>
        </div>
      </Modal>
    </CRMModuleShell>
  );
}
