'use client';
import { useWorkspaceDate } from '@/hooks/use-workspace-date';

import { ParticipantPicker, participantList, validParticipants } from '@/components/crm/ParticipantPicker';
import { VisitCheckIn } from '@/components/crm/VisitLocation';
import { CompleteActivityDialog } from '@/components/crm/CompleteActivityDialog';
import { outcomeLabel } from '@/components/crm/TaskOutcome';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useContext, useMemo, useState } from 'react';
import { Calendar, CalendarDays, CheckCircle2, FileText, List, Mail, MessageSquare, Phone, Clock, AlertCircle, Plus } from 'lucide-react';
import { ActivityCalendar } from '@/components/activities/ActivityCalendar';
import {
  CRMEmptyState,
  CRMErrorState,
  CRMFilterPills,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMStatusBadge,
  CRMToolbar,
} from '@/components/ui/crm';
import { SavedViewsControl } from '@/components/crm/SavedViewsControl';
import { ImportButton } from '@/components/export/ImportButton';
import { BulkWorkButton } from '@/components/crm/BulkWorkButton';
import { ExportButton } from '@/components/export/ExportButton';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { RelatedRecordPicker, type RelatedToField } from '@/components/crm/record-picker';
import { useAuthStore } from '@/stores/auth.store';
import { useActivities, useCreateActivity } from '@/hooks/use-activities';
import { useUiStore } from '@/stores/ui.store';
import Link from 'next/link';

const EMPTY_DRAFT = {
  type: 'CALL',
  subject: '',
  priority: 'NORMAL',
  dueDate: '',
  start: '', end: '', location: '', attendees: '', description: '',
  relatedToField: 'dealId' as RelatedToField,
  relatedToId: '',
};

type ActivityTab = 'all' | 'mine' | 'overdue' | 'upcoming';

interface ActivityItem {
  id: string;
  type: string;
  subject: string;
  status: string;
  priority: string;
  dueDate: string | null;
  startDate: string | null;
  endDate: string | null;
  ownerId: string | null;
  dealId: string | null;
  contactId: string | null;
  leadId: string | null;
  accountId: string | null;
  createdAt: string;
  description: string | null;
  outcome: string | null;
  updatedAt: string;
  location?: string;
  attendees?: string[];
  customFields?: Record<string, unknown>;
}

const TYPE_ICONS: Record<string, React.ReactNode> = {
  CALL: <Phone className="h-4 w-4 text-success" />,
  EMAIL: <Mail className="h-4 w-4 text-primary" />,
  MEETING: <Calendar className="h-4 w-4 text-tertiary" />,
  NOTE: <FileText className="h-4 w-4 text-on-surface-variant" />,
  TASK: <MessageSquare className="h-4 w-4 text-warning" />,
};

const TYPE_LABELS: Record<string, string> = {
  CALL: 'Call',
  EMAIL: 'Email',
  MEETING: 'Meeting',
  VISIT: 'Site visit',
  NOTE: 'Note',
  TASK: 'Task',
};

type BadgeTone = 'blue' | 'emerald' | 'amber' | 'orange' | 'rose' | 'slate';

const PRIORITY_TONES: Record<string, BadgeTone> = {
  URGENT: 'rose',
  HIGH: 'rose',
  NORMAL: 'blue',
  LOW: 'slate',
};

const STATUS_TONES: Record<string, BadgeTone> = {
  TODO: 'slate',
  IN_PROGRESS: 'amber',
  COMPLETED: 'emerald',
  CANCELLED: 'slate',
};

function isOverdue(activity: ActivityItem): boolean {
  if (!activity.dueDate || activity.status === 'COMPLETED' || activity.status === 'CANCELLED') return false;
  return new Date(activity.dueDate) < new Date();
}

export default function ActivitiesPage() {
  const { display } = useWorkspaceDate();
  const [tab, setTab] = useState<ActivityTab>('all');
  const [view, setView] = useState<'list' | 'calendar'>('list');
  const [createOpen, setCreateOpen] = useState(false);
  const [resolving,setResolving] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const toast = useUiStore((s) => s.pushToast);
  const canComplete = useAuthStore(s => s.hasPermission('activities:update'));
  const canCreate = useAuthStore(s => s.hasPermission('activities:create'));
  const userId = useAuthStore((s) => s.userId);

  const filters = useMemo(() => {
    const base: Record<string, unknown> = { page: 1, limit: 50 };
    if (tab === 'mine') base.ownerId = userId;
    if (tab === 'overdue') base.overdue = true;
    if (tab === 'upcoming') {
      base.dueAfter = new Date().toISOString();
      const sevenDays = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      base.dueBefore = sevenDays.toISOString();
    }
    return base;
  }, [tab, userId]);

  const [month, setMonth] = useState(() => new Date());
  const activitiesQuery = useActivities(filters, { enabled: view === 'list' && (tab !== 'mine' || !!userId), allPages: true });
  // Calendar view needs a broader, unfiltered window to place items across the
  // month; it shares the activities cache and only matters when calendar is on.
  const calendarQuery = useActivities({
    calendar: true, limit: 100,
    dueAfter: new Date(month.getFullYear(), month.getMonth(), 1).toISOString(),
    dueBefore: new Date(month.getFullYear(), month.getMonth() + 1, 1, 0, 0, 0, -1).toISOString(),
  }, { enabled: view === 'calendar', allPages: true });
  const ar = useContext(NavigationLocale) === 'ar';
  const [finishing, setFinishing] = useState<ActivityItem | null>(null);
  const createActivity = useCreateActivity();

  const activities = useMemo(() => (activitiesQuery.data?.data ?? []) as ActivityItem[], [activitiesQuery.data]);
  const calendarActivities = useMemo(
    () => (calendarQuery.data?.data ?? []) as ActivityItem[],
    [calendarQuery.data]
  );

  const visible = view === 'calendar' ? calendarActivities : activities;
  const stats = useMemo(
    () => ({
      shown: visible.length,
      overdue: visible.filter((a) => isOverdue(a)).length,
      done: visible.filter((a) => a.status === 'COMPLETED').length,
      open: visible.filter((a) => a.status !== 'COMPLETED' && a.status !== 'CANCELLED').length,
    }),
    [visible]
  );

  const openCreate = () => {
    setDraft(EMPTY_DRAFT);
    setCreateOpen(true);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.subject.trim()) {
      toast({ variant: 'error', title: 'Subject is required' });
      return;
    }
    if (!userId) {
      toast({ variant: 'error', title: 'You must be signed in to create an activity' });
      return;
    }
    if (!draft.relatedToId.trim()) {
      toast({ variant: 'error', title: 'A related record is required' });
      return;
    }
    const visit = draft.type === 'VISIT';
    const start = draft.start ? new Date(draft.start) : null;
    const end = draft.end ? new Date(draft.end) : null;
    const duration = start && end ? (end.getTime()-start.getTime())/60000 : 0;
    if (Boolean(start)!==Boolean(end) || (start && (!Number.isInteger(duration) || duration<=0 || duration>1440)) ||
      (visit && (!start || !draft.location.trim()))) {
      toast({variant:'error',title:'Enter a valid start and end within 24 hours, and a site for visits.'}); return;
    }
    const attendees=participantList(draft.attendees);
    if (!validParticipants(attendees)) { toast({variant:'error',title:'Check attendee emails.'}); return; }
    try {
      await createActivity.mutateAsync({
        type: visit ? 'MEETING' : draft.type,
        startDate: start?.toISOString(), endDate:end?.toISOString(),duration:duration||undefined,
        location:draft.location.trim() || undefined,attendees,description:draft.description.trim() || undefined,
        subject: draft.subject.trim(),
        priority: draft.priority,
        ownerId: userId,
        dueDate: draft.dueDate ? new Date(draft.dueDate).toISOString() : start?.toISOString(),
        [draft.relatedToField]: draft.relatedToId.trim(),
        customFields: visit ? {siteVisit:true} : {},
      } as never);
      toast({ variant: 'success', title: `"${draft.subject.trim()}" created` });
      setCreateOpen(false);
      setDraft(EMPTY_DRAFT);
    } catch (err) {
      toast({ variant: 'error', title: 'Failed to create activity' });
    }
  };

  const tabs: { value: ActivityTab; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'mine', label: 'My Activities' },
    { value: 'overdue', label: 'Overdue' },
    { value: 'upcoming', label: 'Upcoming (7d)' },
  ];

  return (
    <CRMModuleShell className="mx-auto max-w-5xl space-y-6">
      <CRMPageHeader
        eyebrow="Engagement"
        icon={CalendarDays}
        title="Activity Feed"
        description="Calls, emails, meetings, and tasks across your records — with what is overdue surfaced first."
        actions={
          <>
            <ImportButton module="activities" onImported={() => { void activitiesQuery.refetch(); void calendarQuery.refetch(); }} />
            {view === 'list' && <BulkWorkButton module="activities" rows={activities} />}
            <ExportButton module="activities" visible={view === 'list' ? activities : calendarActivities} filters={view === 'list' ? filters : undefined} />
            <SavedViewsControl
              entityType="activity"
              currentFilters={{ tab }}
              onApply={(f) => setTab((f.tab as ActivityTab) ?? 'all')}
            />
            {canCreate && <Button onClick={openCreate}>
              <Plus className="mr-1.5 h-4 w-4" />
              New activity
            </Button>}
          </>
        }
        metrics={
          <CRMMetricGrid>
            <CRMMetricCard icon={FileText} label="In view" value={stats.shown} note="current filter" />
            <CRMMetricCard icon={Clock} label="Open" value={stats.open} note="not yet closed" tone="blue" />
            <CRMMetricCard icon={AlertCircle} label="Overdue" value={stats.overdue} note="past due date" tone="rose" />
            <CRMMetricCard icon={CheckCircle2} label="Completed" value={stats.done} note="marked done" tone="emerald" />
          </CRMMetricGrid>
        }
      />

      <CRMToolbar>
        <CRMSegmentedControl
          value={view}
          onChange={setView}
          options={[
            { value: 'list' as const, label: 'List', icon: List },
            { value: 'calendar' as const, label: 'Calendar', icon: CalendarDays },
          ]}
        />
        {view === 'list' ? <CRMFilterPills value={tab} options={tabs} onChange={setTab} /> : null}
      </CRMToolbar>

      {view === 'calendar' ? (
        calendarQuery.isError ? <button onClick={() => void calendarQuery.refetch()}>Calendar unavailable. Retry</button> :
        <ActivityCalendar monthCursor={month} onMonthChange={setMonth}
          activities={calendarActivities.map((a) => ({
            id: a.id,
            type: a.type,
            subject: a.subject,
            status: a.status,
            dueDate: a.startDate ?? a.dueDate,
          }))}
          loading={calendarQuery.isLoading}
          onAddOnDay={!canCreate ? undefined : (day) => {
            setDraft({ ...EMPTY_DRAFT, dueDate: `${day}T09:00` });
            setCreateOpen(true);
          }}
        />
      ) : (
        <>
      {activitiesQuery.isLoading ? (
        <div className="space-y-3">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="h-20 animate-pulse rounded-xl bg-surface-container-high" />
          ))}
        </div>
      ) : activitiesQuery.isError ? (
        <CRMErrorState
          title="Unable to load activities"
          description="The activity service did not respond. Try again in a moment."
        />
      ) : (
        <div className="space-y-3">
          {activities.map((act) => {
            const overdue = isOverdue(act);
            const typeLabel = TYPE_LABELS[act.type] ?? act.type;
            const icon = TYPE_ICONS[act.type] ?? TYPE_ICONS.TASK;
            return (
              <div
                key={act.id}
                className={`flex items-start gap-4 rounded-xl border bg-surface p-4 transition hover:shadow-sm ${
                  overdue ? 'border-error/30' : 'border-outline-variant'
                }`}
              >
                <div className="mt-0.5 rounded-lg bg-surface-container-low p-2">{icon}</div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-on-surface">{act.subject}</p>
                    <CRMStatusBadge tone={PRIORITY_TONES[act.priority] ?? 'blue'}>{act.priority}</CRMStatusBadge>
                    <CRMStatusBadge tone={STATUS_TONES[act.status] ?? 'slate'}>{act.status}</CRMStatusBadge>
                    {overdue && <CRMStatusBadge tone="rose">Overdue</CRMStatusBadge>}
                  </div>
                  <p className="mt-1 text-xs text-on-surface-variant">
                    {typeLabel}
                    {act.dealId && (
                      <> · <Link href={`/deals/${act.dealId}`} className="text-primary hover:underline">Deal</Link></>
                    )}
                    {act.contactId && (
                      <> · <Link href={`/contacts/${act.contactId}`} className="text-primary hover:underline">Contact</Link></>
                    )}
                    {act.leadId && (
                      <> · <Link href={`/leads/${act.leadId}`} className="text-primary hover:underline">Lead</Link></>
                    )}
                  </p>
                  {act.startDate && <p className="text-xs">{display(act.startDate)} {act.endDate && ' – '+display(act.endDate)}</p>}
                  {act.location && <p className="text-sm">{act.customFields?.siteVisit===true ? 'Site visit · ':''}{act.location}</p>}
                  {!!act.attendees?.length && <p className="text-sm break-all">Participants · {act.attendees.join(', ')}</p>}
                  {typeof act.customFields?.visitStart==='string' && <p className="text-sm">Checked in · {display(act.customFields.visitStart)} · {String(act.customFields.visitArrival??'')}</p>}
                  {typeof act.customFields?.visitDeparture==='string' && <p className="text-sm">Checked out · {String(act.customFields.visitDeparture)}</p>}
                  {typeof act.customFields?.completionBrief==='string' && <p className="text-sm">{act.customFields.completionBrief}</p>}
                  {act.status === 'COMPLETED' && act.outcome && <p className="text-sm">{outcomeLabel(act.outcome, ar)}</p>}
                  {act.dueDate && (
                    <p className={`mt-0.5 text-xs ${overdue ? 'text-error font-medium' : 'text-on-surface-variant'}`}>
                      Due: {display(act.dueDate)}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <span className="text-xs text-on-surface-variant">{display(act.createdAt, false)}</span>
                  {canComplete && act.status !== 'COMPLETED' && act.status !== 'CANCELLED' && act.customFields?.siteVisit===true && !act.customFields.visitStart &&
                    <VisitCheckIn id={act.id} updatedAt={act.updatedAt} details={act.customFields}/>}
                  {canComplete && act.status !== 'COMPLETED' && act.status !== 'CANCELLED' && (
                    <Button
                      variant="secondary"
                      className="h-7 px-2 text-xs"
                      onClick={() => setFinishing(act)}
                    >
                      <CheckCircle2 className="mr-1 h-3 w-3" />
                      Complete
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
          {activities.length === 0 && (
            <div className="rounded-xl border border-outline-variant bg-surface shadow-card">
              <CRMEmptyState
                icon={CalendarDays}
                title="No activities found"
                description={tab === 'overdue' ? 'Nothing overdue — great job!' : 'Log calls, emails, and meetings to track your engagement.'}
                action={
                  canCreate && <Button onClick={openCreate}>
                    <Plus className="mr-1.5 h-4 w-4" />
                    New activity
                  </Button>
                }
              />
            </div>
          )}
        </div>
      )}
        </>
      )}

      {finishing && canComplete && !activitiesQuery.isError && activities.some(a => a.id === finishing.id) &&
        <CompleteActivityDialog activity={finishing} canCreate={canCreate} onClose={outcome => {
          if (outcome) toast({variant: 'success', title: finishing.subject + ' · ' + outcomeLabel(outcome, ar)});
          setFinishing(null);
        }} />}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New activity</DialogTitle>
            <DialogDescription>Log a call, email, meeting, or task.</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="mt-4 space-y-4">
            <div>
              <label className="mb-1 block text-sm font-medium text-on-surface">Type</label>
              <select
                value={draft.type}
                onChange={(e) => setDraft((d) => ({ ...d, type: e.target.value }))}
                className="flex h-9 w-full rounded-md border border-border bg-background px-3 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                {Object.entries(TYPE_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-sm font-medium text-on-surface">Subject</label>
              <Input
                value={draft.subject}
                onChange={(e) => setDraft((d) => ({ ...d, subject: e.target.value }))}
                placeholder="Follow up with client"
                required
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-sm font-medium text-on-surface">Priority</label>
                <select
                  value={draft.priority}
                  onChange={(e) => setDraft((d) => ({ ...d, priority: e.target.value }))}
                  className="flex h-9 w-full rounded-md border border-border bg-background px-3 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <option value="LOW">Low</option>
                  <option value="NORMAL">Normal</option>
                  <option value="HIGH">High</option>
                  <option value="URGENT">Urgent</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-on-surface">Due date</label>
                <Input
                  type="datetime-local"
                  value={draft.dueDate}
                  onChange={(e) => setDraft((d) => ({ ...d, dueDate: e.target.value }))}
                />
              </div>
            </div>
            <p className="text-xs">Times use {Intl.DateTimeFormat().resolvedOptions().timeZone}</p>
            <div className="grid gap-2 md:grid-cols-2">
              <label>Start date and time<Input type="datetime-local" required={draft.type==='VISIT'||!!draft.end} value={draft.start} onChange={e=>setDraft({...draft,start:e.target.value})}/></label>
              <label>End date and time<Input type="datetime-local" required={draft.type==='VISIT'||!!draft.start} value={draft.end} onChange={e=>setDraft({...draft,end:e.target.value})}/></label>
            </div>
            <label className="block">Location<Input maxLength={500} required={draft.type==='VISIT'} value={draft.location} onChange={e=>setDraft({...draft,location:e.target.value})}/></label>
            <label className="block">Purpose and notes<textarea rows={2} maxLength={5000} className="block w-full rounded border p-2" value={draft.description} onChange={e=>setDraft({...draft,description:e.target.value})}/></label>
            <ParticipantPicker onBusy={setResolving} value={draft.attendees} change={attendees=>setDraft(prev=>({...prev,attendees}))}/>
            <RelatedRecordPicker
              value={draft}
              onChange={(record) => setDraft((prev) => ({ ...prev, ...record }))}
            />
            <DialogFooter className="mt-2">
              <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={resolving} isLoading={createActivity.isPending}>
                Create activity
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </CRMModuleShell>
  );
}
