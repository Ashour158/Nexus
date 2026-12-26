'use client';

import { CompleteActivityDialog } from '@/components/crm/CompleteActivityDialog';
import { TaskSchedule, nextAction } from '@/components/crm/TaskSchedule';
import { outcomeLabel } from '@/components/crm/TaskOutcome';
import { useProfile } from '@/hooks/use-profile';
import { useI18n } from '@/i18n/provider';
import { memberLabel } from '@/lib/member-label';
import { RecordReference } from '@/components/crm/record-reference';

import { useRef, useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  AlertCircle,
  CalendarDays,
  CheckCircle2,
  CheckSquare,
  Clock,
  Filter,
  Plus,
  Search,
  UserRound,
} from 'lucide-react';
import { toDateInput, taskDueChange } from './task-time';
import { cn } from '@/lib/cn';
import { useActivities, useCreateActivity, useUpdateActivity } from '@/hooks/use-activities';
import { useUsers } from '@/hooks/use-users';
import { RelatedRecordPicker, type RelatedToField } from '@/components/crm/record-picker';
import { useAuthStore } from '@/stores/auth.store';
import { useUiStore } from '@/stores/ui.store';
import { Button } from '@/components/ui/button';
import { ImportButton } from '@/components/export/ImportButton';
import { BulkWorkButton } from '@/components/crm/BulkWorkButton';
import { ExportButton } from '@/components/export/ExportButton';
import {
  CRMEmptyState,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMSidePanel,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';

const EMPTY_CREATE_DRAFT = {
  subject: '',
  description: '',
  dueDate: '',
  priority: 'NORMAL',
  status: 'PLANNED',
  relatedToField: 'dealId' as RelatedToField,
  relatedToId: '',
};

function customerTime(task: TaskItem) {
  const timeZone = task.customFields?.callbackZone;
  if (!task.dueDate || !timeZone || typeof timeZone !== 'string') return null;
  try {
    return <small className="block">{new Date(task.dueDate).toLocaleString(undefined, {
      dateStyle: 'medium', timeStyle: 'short', timeZone,
    })} · {timeZone}</small>;
  } catch { return null; }
}

interface TaskItem {
  customFields?: { callbackZone?: string };
  id: string;
  type: string;
  subject: string;
  status: string;
  priority: string;
  dueDate: string | null;
  ownerId: string | null;
  dealId: string | null;
  contactId: string | null;
  leadId: string | null;
  accountId: string | null;
  createdAt: string;
  updatedAt: string;
  description: string | null;
  outcome: string | null;
}

function editable(task?: TaskItem | null) {
  return {
    subject: task?.subject ?? '',
    description: task?.description ?? '',
    dueDate: toDateInput(task?.dueDate ?? null),
    priority: task?.priority ?? 'NORMAL',
    ownerId: task?.ownerId ?? '',
    status: task?.status ?? 'PLANNED',
  };
}
type Edit = ReturnType<typeof editable>;

type StatusFilter = 'all' | 'open' | 'in-progress' | 'completed';
type PriorityFilter = 'all' | 'URGENT' | 'HIGH' | 'NORMAL' | 'LOW';
type DueFilter = 'all' | 'overdue' | 'today' | 'week';

type BadgeTone = 'blue' | 'emerald' | 'amber' | 'orange' | 'rose' | 'slate';

const PRIORITY_TONES: Record<string, BadgeTone> = {
  URGENT: 'rose',
  HIGH: 'rose',
  NORMAL: 'amber',
  LOW: 'emerald',
};

const STATUS_TONES: Record<string, BadgeTone> = {
  TODO: 'blue',
  PLANNED: 'blue',
  IN_PROGRESS: 'amber',
  COMPLETED: 'emerald',
  DONE: 'emerald',
  CANCELLED: 'slate',
};

function isCompleted(task: TaskItem): boolean {
  return task.status === 'COMPLETED' || task.status === 'DONE';
}

function isOverdue(task: TaskItem): boolean {
  if (!task.dueDate || isCompleted(task) || task.status === 'CANCELLED') return false;
  return new Date(task.dueDate).getTime() < Date.now();
}

export default function TasksPage(): ReactElement {
  const { t, locale } = useI18n();
  const {data: profile} = useProfile();
  function formatDate(value: string | null) {
    if (!value) return t('dailySales.Noduedate', undefined, 'No due date');
    const format = profile?.profile?.dashboardLayout?.dateFormat;
    const date = new Date(value);
    const timeZone = profile?.timezone || undefined;
    try {
      const dateLabel = format ? new Intl.DateTimeFormat(format === 'YYYY-MM-DD' ? 'sv-SE' : format === 'MM/DD/YYYY' ? 'en-US' : 'en-GB',
        {day:'2-digit',month:'2-digit',year:'numeric',timeZone}).format(date) :
        date.toLocaleDateString(locale, {dateStyle:'medium',timeZone});
      return dateLabel + ' · ' + date.toLocaleTimeString(locale,{hour:'numeric',minute:'2-digit',timeZone,timeZoneName:'short'});
    } catch { return date.toLocaleString(locale); }
  }
  function translatedStatus(value:string) {
    const key: Record<string,string> = {TODO:'Open',DONE:'Completed',CANCELLED:'Cancelled',PLANNED:'Planned',IN_PROGRESS:'InProgress',COMPLETED:'Completed',
      URGENT:'Urgent',HIGH:'High',NORMAL:'Medium',LOW:'Low'};
    return locale === 'ar' && key[value] ? t('dailySales.'+key[value]) : value.replace('_',' ');
  }
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>('all');
  const [dueFilter, setDueFilter] = useState<DueFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [coaching, setCoaching] = useState<{ repId: string; period: string; requestId: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState(EMPTY_CREATE_DRAFT);
  const [edits, setEdits] = useState<Record<string, { version: string; draft: Edit }>>({});

  const toast = useUiStore((s) => s.pushToast);
  const [rescheduling, setRescheduling] = useState(false);
  const [finishing, setFinishing] = useState<TaskItem | null>(null);
  const canEdit = useAuthStore(s => s.hasPermission('activities:update'));
  const canCreate = useAuthStore(s => s.hasPermission('activities:create'));
  const userId = useAuthStore((s) => s.userId);
  useEffect(() => {
    if (!userId) return;
    const query = new URLSearchParams(window.location.search);
    const taskId = query.get('taskId');
    if (taskId) setSelectedId(taskId);
    if (!canCreate) return;
    const repId = query.get('coach');
    const period = query.get('period');
    if (!repId || !period || !/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(period)) return;
    const due = new Date();
    do { due.setDate(due.getDate() + 1); } while (due.getDay() === 0 || due.getDay() === 6);
    due.setHours(10, 0, 0, 0);
    const dueDate = toDateInput(due.toISOString());
    setCoaching({ repId, period, requestId: crypto.randomUUID() });
    setCreateDraft({
      ...EMPTY_CREATE_DRAFT, dueDate, priority: 'HIGH',
      subject: 'Coaching with ' + (query.get('name') || repId).slice(0, 90) + ' · ' + period,
      description: [query.get('reason') || 'Review pipeline', 'Seller · ' + repId, 'Manager · ' + userId, 'Period · ' + period].join('\n'),
    });
    setCreateOpen(true);
    // Reload must show the saved task, not a second draft.
    window.history.replaceState(window.history.state, '', window.location.pathname);
  }, [userId, canCreate]);
  const [allTeam, setAllTeam] = useState(false);
  const today = new Date();
  const midnight = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
  const range = dueFilter === 'today' ? 1 : dueFilter === 'week' ? 7 : 0;
  const filters = {
    type: 'TASK' as const, ownerId: allTeam ? undefined : userId ?? undefined,
    q: search.trim() || undefined, priority: priorityFilter === 'all' ? undefined : priorityFilter,
    status: statusFilter === 'all' ? undefined : ({
      open: 'OPEN', 'in-progress': 'IN_PROGRESS', completed: 'COMPLETED',
    } as const)[statusFilter],
    overdue: dueFilter === 'overdue' || undefined,
    dueAfter: range ? midnight(0).toISOString() : undefined,
    dueBefore: range ? new Date(midnight(range).getTime() - 1).toISOString() : undefined,
  };
  const tasksQuery = useActivities({ ...filters, limit: 100 }, { enabled: allTeam || Boolean(userId), allPages: true });
  const usersQuery = useUsers({forTask:true});
  const [newOwner, setNewOwner] = useState('');
  const submission = useRef<{ body: string; key: string } | null>(null);
  const creating = useRef(false);
  const updateActivity = useUpdateActivity();
  const createActivity = useCreateActivity();

  const ownerMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const user of usersQuery.data?.data ?? []) {
      map.set(user.id, memberLabel(user));
    }
    return map;
  }, [usersQuery.data]);

  const tasks = useMemo(() => {
    // A changed filter can temporarily retain the previous team page.
    if (tasksQuery.isError || tasksQuery.isPlaceholderData || (!allTeam && !userId)) return [];
    return (tasksQuery.data?.data ?? []) as TaskItem[];
  }, [tasksQuery.data, tasksQuery.isError, tasksQuery.isPlaceholderData, allTeam, userId]);

  const filteredTasks = tasks;

  const selectedTask = useMemo(
    () => filteredTasks.find((task) => task.id === selectedId) ?? filteredTasks[0] ?? null,
    [filteredTasks, selectedId]
  );

  useEffect(() => {
    if (selectedTask) setSelectedId(selectedTask.id);
  }, [selectedTask]);

  // Keep pending edits bound to the version the seller actually read. Refetches
  // must never erase text or silently rebase it onto another user's update.
  const tenant = useAuthStore(s => s.tenantId);
  const editKey = (id: string) => JSON.stringify([tenant,userId,id]);
  const key = editKey(selectedTask?.id ?? '');
  const editing = edits[key];
  const stale = !!editing && editing.version !== selectedTask?.updatedAt;
  const draft = editing?.draft ?? editable(selectedTask);
  function setDraft(update: (value: Edit) => Edit) {
    if (!selectedTask) return;
    setEdits(previous => ({
      ...previous, [key]: {
        version: previous[key]?.version ?? selectedTask.updatedAt,
        draft: update(previous[key]?.draft ?? editable(selectedTask)),
      },
    }));
  }
  function discard() {
    setEdits(previous => {
      const next = {...previous};
      delete next[key];
      return next;
    });
  }

  const stats = useMemo(() => {
    const completed = tasks.filter(isCompleted).length;
    const overdue = tasks.filter(isOverdue).length;
    const high = tasks.filter((task) => ['HIGH', 'URGENT'].includes(task.priority) && !isCompleted(task) && task.status !== 'CANCELLED').length;
    return { total: tasks.length, completed, overdue, high };
  }, [tasks]);

  function advance(task: TaskItem) {
    const next = nextAction(filteredTasks, task.id, Date.now());
    if (next) setSelectedId(next.id);
  }

  function openCreate(): void {
    setCoaching(null);
    setCreateDraft(EMPTY_CREATE_DRAFT);
    setCreateOpen(true);
  }

  async function handleCreate(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!createDraft.subject.trim()) {
      toast({ variant: 'error', title: t('dailySales.Titleisrequired', undefined, 'Title is required') });
      return;
    }
    if (!userId) {
      toast({ variant: 'error', title: t('dailySales.Youmustbesignedintocreateatask', undefined, 'You must be signed in to create a task') });
      return;
    }
    if (coaching && (!createDraft.description.trim() || !createDraft.dueDate)) {
      toast({ variant: 'error', title: t('dailySales.Addthecoachingreasonandduedate', undefined, 'Add the coaching reason and due date') });
      return;
    }
    if (!coaching && !createDraft.relatedToId.trim()) {
      toast({ variant: 'error', title: t('dailySales.Arelatedrecordisrequired', undefined, 'A related record is required') });
      return;
    }
    if (creating.current) return;
    creating.current = true;
    try {
      const body = JSON.stringify([createDraft, newOwner, coaching]);
      if (submission.current?.body !== body) submission.current = { body, key: crypto.randomUUID() };
      await createActivity.mutateAsync({
        requestKey: submission.current.key,
        type: 'TASK',
        subject: createDraft.subject.trim(),
        description: createDraft.description.trim() || undefined,
        priority: createDraft.priority,
        ownerId: coaching ? userId : newOwner || userId,
        ...taskDueChange(createDraft.dueDate, null),
        ...(coaching ? { entityType: 'COACHING', entityId: coaching.repId,
          customFields: { period: coaching.period, requestId: coaching.requestId } } :
          { [createDraft.relatedToField]: createDraft.relatedToId.trim(), customFields: {} }),
      } as never);
      toast({ variant: 'success', title: `"${createDraft.subject.trim()}" created` });
      setCreateOpen(false);
      submission.current = null;
      setNewOwner('');
      setCreateDraft(EMPTY_CREATE_DRAFT);
    } catch {
      toast({ variant: 'error', title: t('dailySales.Failedtocreatetask', undefined, 'Failed to create task') });
    } finally {
      creating.current = false;
    }
  }

  async function handleSave(): Promise<void> {
    if (!selectedTask || !canEdit || stale || !editing || updateActivity.isPending) return;
    try {
      await updateActivity.mutateAsync({
        id: selectedTask.id,
        updatedAt: editing.version,
        data: {
          subject: draft.subject,
          description: draft.description || undefined,
          ...taskDueChange(draft.dueDate, selectedTask.dueDate),
          priority: draft.priority as never,
          status: draft.status as never,
          ...(draft.ownerId && draft.ownerId !== selectedTask.ownerId ? { ownerId: draft.ownerId } : {}),
        },
      });
      discard();
      toast({ variant: 'success', title: t('dailySales.Taskupdated', undefined, 'Task updated') });
    } catch {
      void tasksQuery.refetch();
      toast({ variant: 'error', title: t('dailySales.Failedtosavetask', undefined, 'Failed to save task') });
    }
  }

  return (
    <CRMModuleShell className="space-y-6">
      <CRMPageHeader
        eyebrow={t('dailySales.Executionqueue', undefined, 'Execution queue')}
        icon={CheckSquare}
        title={t('dailySales.Tasks', undefined, 'Tasks')}
        description={t('dailySales.Managefollowupsownershipprioritiesanddueda', undefined, 'Manage follow-ups, ownership, priorities, and due dates efficiently.')}
        actions={
          <>
            <ImportButton module="tasks" onImported={() => { void tasksQuery.refetch(); }} />
            <BulkWorkButton module="activities" rows={filteredTasks} />
            <ExportButton module="tasks" visible={tasks} filters={filters} />
            {canCreate && <Button onClick={openCreate}>
              <Plus className="mr-1.5 h-4 w-4" />
              {t('dailySales.AddTask', undefined, 'Add Task')}
            </Button>}
          </>
        }
        metrics={
          tasksQuery.isError ? <p role="status">Totals unavailable</p> : <CRMMetricGrid>
            <CRMMetricCard icon={CheckSquare} label={t('dailySales.Matchingtasks', undefined, 'Matching tasks')} value={stats.total} tone="blue" />
            <CRMMetricCard icon={AlertCircle} label={t('dailySales.HighPriority', undefined, 'High Priority')} value={stats.high} tone="rose" />
            <CRMMetricCard icon={Clock} label={t('dailySales.Overdue', undefined, 'Overdue')} value={stats.overdue} tone="amber" />
            <CRMMetricCard icon={CheckCircle2} label={t('dailySales.Completed', undefined, 'Completed')} value={stats.completed} tone="emerald" />
          </CRMMetricGrid>
        }
      />

      <CRMToolbar>
        <label className="inline-flex items-center gap-2 text-sm">
          <input type="checkbox" checked={allTeam} onChange={(event) => setAllTeam(event.target.checked)} />
          {t('dailySales.Allteamtasks', undefined, 'All team tasks')}
        </label>
        <label className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('dailySales.Searchtasks', undefined, 'Search tasks...')}
            className="h-12 w-full rounded-lg border border-outline-variant bg-surface-container-high pl-10 pr-3 text-sm text-on-surface outline-none transition focus:border-primary/40 focus:bg-surface focus:ring-2 focus:ring-primary/30"
          />
        </label>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <FilterSelect label={t('dailySales.Status', undefined, 'Status')} value={statusFilter} onChange={(value) => setStatusFilter(value as StatusFilter)} options={[
            ['all', t('dailySales.All', undefined, 'All')],
            ['open', t('dailySales.Open', undefined, 'Open')],
            ['in-progress', t('dailySales.InProgress', undefined, 'In Progress')],
            ['completed', t('dailySales.Completed', undefined, 'Completed')],
          ]} />
          <FilterSelect label={t('dailySales.Priority', undefined, 'Priority')} value={priorityFilter} onChange={(value) => setPriorityFilter(value as PriorityFilter)} options={[
            ['all', t('dailySales.All', undefined, 'All')],
            ['URGENT', t('dailySales.Urgent', undefined, 'Urgent')], ['HIGH', t('dailySales.High', undefined, 'High')],
            ['NORMAL', t('dailySales.Medium', undefined, 'Medium')],
            ['LOW', t('dailySales.Low', undefined, 'Low')],
          ]} />
          <FilterSelect label={t('dailySales.DueDate', undefined, 'Due Date')} value={dueFilter} onChange={(value) => setDueFilter(value as DueFilter)} options={[
            ['all', t('dailySales.All', undefined, 'All')],
            ['overdue', t('dailySales.Overdue', undefined, 'Overdue')],
            ['today', t('dailySales.Today', undefined, 'Today')],
            ['week', t('dailySales.Next7Days', undefined, 'Next 7 Days')],
          ]} />
        </div>
      </CRMToolbar>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <section className="min-w-0">
          <CRMTableShell>
            {tasksQuery.isError ? (
              <button className="m-4 underline" onClick={() => void tasksQuery.refetch()}>{t('dailySales.TasksunavailableRetry', undefined, 'Tasks unavailable. Retry')}</button>
            ) : tasksQuery.isLoading ? (
              <div className="space-y-3 p-4">
                {[...Array(5)].map((_, index) => (
                  <div key={index} className="h-16 animate-pulse rounded-lg bg-surface-container-high" />
                ))}
              </div>
            ) : filteredTasks.length === 0 ? (
              <CRMEmptyState
                icon={CheckSquare}
                title={t('dailySales.Notasksfound', undefined, 'No tasks found')}
                description={t('dailySales.Changefiltersorcreateanewtaskfromtheactivi', undefined, 'Change filters or create a new task from the activity workflow.')}
              />
            ) : (
              <table className="w-full min-w-[760px] text-sm">
                <thead className="bg-surface-container-low text-xs font-semibold uppercase tracking-wider text-on-surface-variant">
                  <tr>
                    <th className="w-2/5 p-4 text-start">{t('dailySales.TaskName', undefined, 'Task Name')}</th>
                    <th className="p-4 text-start">{t('dailySales.DueDate', undefined, 'Due Date')}</th>
                    <th className="p-4 text-start">{t('dailySales.Priority', undefined, 'Priority')}</th>
                    <th className="p-4 text-start">{t('dailySales.AssignedTo', undefined, 'Assigned To')}</th>
                    <th className="p-4 text-start">{t('dailySales.Status', undefined, 'Status')}</th>
                    <th className="p-4 text-start">{t('dailySales.Action', undefined, 'Action')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {filteredTasks.map((task) => (
                    <tr
                      key={task.id}
                      onClick={() => !rescheduling && setSelectedId(task.id)}
                      className={cn(
                        'cursor-pointer transition hover:bg-surface-container-low',
                        selectedTask?.id === task.id && 'bg-primary-container/70'
                      )}
                    >
                      <td className={cn('p-4 font-semibold', selectedTask?.id === task.id ? 'text-primary' : 'text-on-surface')}>
                        <button type="button" className="text-start" disabled={rescheduling} aria-pressed={task.id === selectedId}
                          onClick={() => setSelectedId(task.id)}>{task.subject}</button>
                        {isOverdue(task) ? (
                          <CRMStatusBadge tone="rose" className="ml-2 uppercase">
                            {t('dailySales.Overdue', undefined, 'Overdue')}
                          </CRMStatusBadge>
                        ) : null}
                      </td>
                      <td className="p-4 text-on-surface-variant">{formatDate(task.dueDate)}{customerTime(task)}</td>
                      <td className="p-4">
                        <CRMStatusBadge tone={PRIORITY_TONES[task.priority] ?? 'amber'} className="uppercase">
                          {translatedStatus(task.priority)}
                        </CRMStatusBadge>
                      </td>
                      <td className="p-4 text-on-surface-variant">{task.ownerId ? ownerMap.get(task.ownerId) ?? 'Team member' : t('dailySales.Unassigned', undefined, 'Unassigned')}</td>
                      <td className="p-4">
                        <CRMStatusBadge tone={STATUS_TONES[task.status] ?? 'blue'} className="uppercase">
                          {translatedStatus(task.status)}
                        </CRMStatusBadge>
                      </td>
                      <td className="p-4">
                        {isCompleted(task) ? (
                          <span className="text-xs font-semibold text-on-surface-variant">{task.outcome ? outcomeLabel(task.outcome, locale === 'ar') : t('dailySales.Completed', undefined, 'Completed')}</span>
                        ) : !canEdit || task.status === 'CANCELLED' ? null : (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              setFinishing(task);
                            }}
                            disabled={rescheduling || updateActivity.isPending || !!edits[editKey(task.id)]}
                            className="font-semibold text-primary hover:underline"
                          >
                            {t('dailySales.Complete', undefined, 'Complete')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CRMTableShell>
        </section>

        <CRMSidePanel
          title={t('dailySales.Selectedtask', undefined, 'Selected task')}
          description={t('dailySales.Inspectandeditthetaskhighlightedinthequeue', undefined, 'Inspect and edit the task highlighted in the queue.')}
          className="xl:sticky xl:top-4 xl:self-start"
        >
          {selectedTask ? (
            <>
            {canEdit && <TaskSchedule key={selectedTask.id} task={selectedTask}
              disabled={rescheduling || updateActivity.isPending || !!editing}
              setBusy={setRescheduling} onSaved={due => {
                advance(selectedTask);
                toast({variant: 'success', title: selectedTask.subject + ' · ' + formatDate(due)});
              }} />}
            {editing && <p className="mt-2 text-sm" role="status">{stale
              ? (locale === 'ar' ? 'تغيرت المهمة. انسخ تعديلاتك ثم ألغها لعرض أحدث نسخة.' : 'Task changed. Copy your edits and cancel to load the latest version.')
              : (locale === 'ar' ? 'احفظ التعديلات أو ألغها قبل التأجيل أو الإنهاء.' : 'Save or cancel edits before snoozing or completing.')}</p>}
            <form className="mt-4" onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
              <fieldset className="space-y-4" disabled={!canEdit || rescheduling || updateActivity.isPending}>
              <Field label={t('dailySales.TaskName', undefined, 'Task Name')}>
                <input className="form-input h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30" value={draft.subject} onChange={(event) => setDraft((prev) => ({ ...prev, subject: event.target.value }))} />
              </Field>
              <Field label={t('dailySales.Description', undefined, 'Description')}>
                <textarea className="form-textarea min-h-28 w-full resize-none rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30" value={draft.description} onChange={(event) => setDraft((prev) => ({ ...prev, description: event.target.value }))} />
              </Field>
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
                <Field label={t('dailySales.Duedateandtimelocal', undefined, 'Due date and time (local)')}>
                  <input type="datetime-local" className="form-input h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30" value={draft.dueDate} onChange={(event) => setDraft((prev) => ({ ...prev, dueDate: event.target.value }))} />
                </Field>
                <Field label={t('dailySales.Priority', undefined, 'Priority')}>
                  <select className="form-select h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30" value={draft.priority} onChange={(event) => setDraft((prev) => ({ ...prev, priority: event.target.value }))}>
                    <option value="LOW">{t('dailySales.Low', undefined, 'Low')}</option>
                    <option value="NORMAL">{t('dailySales.Medium', undefined, 'Medium')}</option>
                    <option value="URGENT">{translatedStatus("URGENT")}</option>
                    <option value="HIGH">{t('dailySales.High', undefined, 'High')}</option>
                  </select>
                </Field>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
                <Field label={t('dailySales.AssignedTo', undefined, 'Assigned To')}>
                  <select className="form-select h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30" value={draft.ownerId} onChange={(event) => setDraft((prev) => ({ ...prev, ownerId: event.target.value }))}>
                    {/* Every task has an owner; the select only offers someone to hand it to. */}
                    {!draft.ownerId && <option value="" disabled>{t('dailySales.Chooseanowner', undefined, 'Choose an owner')}</option>}
                    {(usersQuery.data?.data ?? []).map((user) => (
                      <option key={user.id} value={user.id}>{memberLabel(user)}</option>
                    ))}
                  </select>
                </Field>
                <Field label={t('dailySales.Status', undefined, 'Status')}>
                  <select className="form-select h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30" value={draft.status} onChange={(event) => setDraft((prev) => ({ ...prev, status: event.target.value }))}>
                    <option value="PLANNED">{t('dailySales.Planned', undefined, 'Planned')}</option>
                    <option value="IN_PROGRESS">{t('dailySales.InProgress', undefined, 'In Progress')}</option>
                    {isCompleted(selectedTask) && <option value="COMPLETED">{t('dailySales.Completed', undefined, 'Completed')}</option>}
                  </select>
                </Field>
              </div>

              <div>
                <p className="mb-1 text-sm font-medium text-on-surface">{t('dailySales.AssociatedRecord', undefined, 'Associated Record')}</p>
                <div className="space-y-2 rounded-lg bg-surface-container-high p-3 text-sm">
                  <AssociatedLink href={selectedTask.leadId ? `/leads/${selectedTask.leadId}` : null} label={t('dailySales.Lead', undefined, 'Lead')} value={selectedTask.leadId} />
                  <AssociatedLink href={selectedTask.dealId ? `/deals/${selectedTask.dealId}` : null} label={t('dailySales.Deal', undefined, 'Deal')} value={selectedTask.dealId} />
                  <AssociatedLink href={selectedTask.contactId ? `/contacts/${selectedTask.contactId}` : null} label={t('dailySales.Contact', undefined, 'Contact')} value={selectedTask.contactId} />
                  <AssociatedLink href={selectedTask.accountId ? `/accounts/${selectedTask.accountId}` : null} label={t('dailySales.Account', undefined, 'Account')} value={selectedTask.accountId} />
                </div>
              </div>

              <div className="grid gap-3 rounded-lg border border-outline-variant bg-surface-container-low p-3 text-sm text-on-surface-variant">
                <span className="inline-flex items-center gap-2"><CalendarDays className="h-4 w-4 text-primary" /> {t('dailySales.Created', undefined, 'Created')} {formatDate(selectedTask.createdAt)}</span>
                <span className="inline-flex items-center gap-2"><UserRound className="h-4 w-4 text-primary" /> {t('dailySales.Owner', undefined, 'Owner')} {selectedTask.ownerId ? ownerMap.get(selectedTask.ownerId) ?? (locale === 'ar' ? 'عضو الفريق' : 'Team member') : t('dailySales.Unassigned', undefined, 'Unassigned')}</span>
                {isOverdue(selectedTask) ? <span className="inline-flex items-center gap-2 text-error"><AlertCircle className="h-4 w-4" /> This task is overdue</span> : null}
              </div>

              <div className="flex justify-end gap-3 border-t border-outline-variant pt-4">
                <button type="button" className="h-10 rounded-lg bg-surface-container-high px-4 text-sm font-bold text-on-surface" onClick={discard}>
                  {t('dailySales.Cancel', undefined, 'Cancel')}
                </button>
                <Button type="submit" className="h-10 px-4 text-sm font-bold" disabled={!canEdit || stale || !editing} isLoading={updateActivity.isPending}>
                  <CheckCircle2 className="mr-2 h-4 w-4" />
                  {t('dailySales.SaveChanges', undefined, 'Save Changes')}
                </Button>
              </div>
              </fieldset>
            </form>
            </>
          ) : (
            <CRMEmptyState
              icon={Clock}
              title={t('dailySales.Notaskselected', undefined, 'No task selected')}
              description={t('dailySales.Selectataskfromthequeuetoinspectandeditit', undefined, 'Select a task from the queue to inspect and edit it.')}
              className="rounded-lg border border-dashed border-outline-variant bg-surface-container-low"
            />
          )}
        </CRMSidePanel>
      </div>

      {finishing && canEdit && filteredTasks.some(task => task.id === finishing.id) &&
        <CompleteActivityDialog activity={finishing} canCreate={canCreate} onClose={outcome => {
          if (outcome) {
            advance(finishing);
            toast({variant: 'success', title: finishing.subject + ' · ' + outcomeLabel(outcome, locale === 'ar')});
          }
          setFinishing(null);
        }} />}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('dailySales.Newtask', undefined, 'New task')}</DialogTitle>
            <DialogDescription>{t('dailySales.Createafollowuptaskwithanownerandduedate', undefined, 'Create a follow-up task with an owner and due date.')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="mt-4 space-y-4">
            {!coaching && <Field label={t('dailySales.Owner', undefined, 'Owner')}>
              <select className="form-select h-11 w-full rounded-lg" value={newOwner} onChange={e => setNewOwner(e.target.value)}>
                <option value="">{t('dailySales.Me', undefined, 'Me')}</option>
                {Array.from(ownerMap).filter(([id]) => id !== userId).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </Field>}
            <Field label={t('dailySales.Title', undefined, 'Title')}>
              <input
                className="form-input h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30"
                value={createDraft.subject}
                onChange={(event) => setCreateDraft((prev) => ({ ...prev, subject: event.target.value }))}
                placeholder={t('dailySales.Callbacktheprospect', undefined, 'Call back the prospect')}
                required
              />
            </Field>
            <Field label={t('dailySales.Description', undefined, 'Description')}>
              <textarea
                className="form-textarea min-h-24 w-full resize-none rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30"
                value={createDraft.description}
                onChange={(event) => setCreateDraft((prev) => ({ ...prev, description: event.target.value }))}
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('dailySales.Duedateandtimelocal', undefined, 'Due date and time (local)')}>
                <input
                  type="datetime-local"
                  className="form-input h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30"
                  value={createDraft.dueDate}
                  onChange={(event) => setCreateDraft((prev) => ({ ...prev, dueDate: event.target.value }))}
                />
              </Field>
              <Field label={t('dailySales.Priority', undefined, 'Priority')}>
                <select
                  className="form-select h-11 w-full rounded-lg border-outline-variant text-sm focus:border-primary focus:ring-primary/30"
                  value={createDraft.priority}
                  onChange={(event) => setCreateDraft((prev) => ({ ...prev, priority: event.target.value }))}
                >
                  <option value="LOW">{t('dailySales.Low', undefined, 'Low')}</option>
                  <option value="NORMAL">{t('dailySales.Medium', undefined, 'Medium')}</option>
                  <option value="HIGH">{t('dailySales.High', undefined, 'High')}</option>
                  <option value="URGENT">{t('dailySales.Urgent', undefined, 'Urgent')}</option>
                </select>
              </Field>
            </div>
            {coaching ? <p className="text-sm">{t('dailySales.Coaching')} · {coaching.period} · {t('dailySales.Seller')} {coaching.repId} · {t('dailySales.Manager')} {userId}</p> :
            <RelatedRecordPicker
              value={createDraft}
              onChange={(record) => setCreateDraft((prev) => ({ ...prev, ...record }))}
            />}
            <DialogFooter className="mt-2">
              <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>
                {t('dailySales.Cancel', undefined, 'Cancel')}
              </Button>
              <Button type="submit" isLoading={createActivity.isPending}>
                {t('dailySales.Createtask', undefined, 'Create task')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </CRMModuleShell>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<[string, string]>;
}): ReactElement {
  return (
    <label className="relative min-w-[160px]">
      <Filter className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
      <select
        value={value}
        aria-label={label}
        onChange={(event) => onChange(event.target.value)}
        className="h-12 w-full rounded-lg border border-outline-variant bg-surface pl-9 pr-8 text-sm font-medium text-on-surface outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/30"
      >
        {options.map(([optionValue, optionLabel]) => (
          <option key={optionValue} value={optionValue}>{label}: {optionLabel}</option>
        ))}
      </select>
    </label>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }): ReactElement {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-on-surface">{label}</span>
      {children}
    </label>
  );
}

function AssociatedLink({ href, label, value }: { href: string | null; label: string; value: string | null }): ReactElement | null {
  if (!value) return null;
  return href ? (
    <span className="flex items-center gap-2 font-medium text-on-surface">
      <CheckSquare className="h-4 w-4" />
      {label} · <RecordReference path={href} label={label}/>
    </span>
  ) : (
    <span className="flex items-center gap-2 font-medium text-on-surface">
      <CheckSquare className="h-4 w-4 text-primary" />
      {label}: {value}
    </span>
  );
}
