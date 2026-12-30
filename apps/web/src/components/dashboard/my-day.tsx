import { ApprovalDetailDrawer } from '@/components/approvals/ApprovalDetailDrawer';
import { useUsers } from '@/hooks/use-users';
import { memberLabel } from '@/lib/member-label';
import { NavigationLocale, useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { OutreachActions } from '@/components/crm/OutreachActions';
import { StepPane } from '@/components/cadences/DueStepsQueue';
import { TaskSchedule } from '../crm/TaskSchedule';
import { TaskOutcome, completionPayload, type CompletionDraft } from '../crm/TaskOutcome';
import { useDayAgenda, type AgendaItem, dueDay, localDay, timeZone } from './day-agenda';
import Link from 'next/link';
import { useState, useContext, type FormEvent } from 'react';
import { ArrowUpRight, CalendarDays, Check } from 'lucide-react';
import type { Activity } from '@nexus/shared-types';
import { useAuthStore } from '@/stores/auth.store';
import { useActivities, useCompleteActivity, useUpdateActivity } from '@/hooks/use-activities';
import { useCreateNote } from '@/hooks/use-notes';
import { useDeal, useUpdateDeal } from '@/hooks/use-deals';
import { useContact } from '@/hooks/use-contacts';
import { CompanyMark, OwnerMark } from '@/components/deals/record-marks';
import { Skeleton } from '@/components/ui/skeleton';
import {
  amount, closeDay, closeWarning, companyName, dateLabel, dealCount,
  isComplete, offset, pending, registerUrl, total, type SalesDeal, type StageMap,
} from './sales-model';

const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });

type Work = AgendaItem | { kind: 'task'; id: string; title: string; at: string; priority: string; task: Activity };

function orderDay(items: Work[], now: Date) {
  const weight: Record<string, number> = { URGENT: 4, HIGH: 3, NORMAL: 2, LOW: 1 };
  return items.map(item => {
    // Date-only deadlines refer to the seller's local calendar day.
    const time = Date.parse(item.at.length === 10 ? item.at + 'T00:00:00' : item.at);
    const at = Number.isFinite(time) ? time : Infinity;
    const delta = at - now.getTime();
    const imminent = item.kind === 'meeting' && delta >= -15 * 60000 && delta <= 15 * 60000;
    const bucket = imminent ? 0 : delta <= 0 || item.kind === 'lead' ? 1 : at < Infinity ? 2 : 3;
    return { item, bucket, at, priority: weight[item.priority ?? 'NORMAL'] ?? 2 };
  }).sort((a,b) => a.bucket - b.bucket || b.priority - a.priority || a.at - b.at || a.item.id.localeCompare(b.item.id))
    .map(row => row.item);
}

// Scope the drawer to the selected, still-authorized item. Switching items
// or losing approval rights must discard an open review, even if access returns.
function AgendaReview({ requestId, userId }: { requestId: string; userId: string }) {
  const ar = useContext(NavigationLocale) === 'ar';
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="p-4 text-primary" onClick={() => setOpen(true)}>
      {ar ? 'مراجعة الطلب' : 'Review request'}
    </button>
    {open && <ApprovalDetailDrawer requestId={requestId} currentUserId={userId} isAdmin={false} onClose={() => setOpen(false)} />}
  </>;
}

function TaskHandoff({ task, disabled, assign }: {
  task: Activity; disabled: boolean; assign: (owner: string) => void;
}) {
  const ar = useContext(NavigationLocale) === 'ar';
  const [owner, setOwner] = useState('');
  const directory = useUsers({ forTask: true });
  const options = (directory.isError ? [] : directory.data?.data ?? []).filter(u => u.isActive && u.id !== task.ownerId);
  if (directory.isError) return <button className="text-sm text-primary" onClick={() => void directory.refetch()}>
    {ar ? 'إعادة تحميل أعضاء الفريق' : 'Retry loading assignees'}
  </button>;
  if (!options.length) return null;
  return <fieldset disabled={disabled} className="flex flex-wrap items-end gap-2 text-sm">
    <label className="min-w-0 flex-1">{ar ? 'المسؤول الجديد' : 'New owner'}
      <select className="block w-full rounded border border-outline-variant bg-surface p-2"
        value={owner} onChange={event => setOwner(event.target.value)}>
        <option value="">{ar ? 'اختر عضوًا' : 'Choose a team member'}</option>
        {options.map(user => <option key={user.id} value={user.id}>{memberLabel(user)}</option>)}
      </select>
    </label>
    <button type="button" className="py-2 font-semibold text-primary" disabled={!options.some(u => u.id === owner)}
      onClick={() => assign(owner)}>{ar ? 'إعادة الإسناد' : 'Reassign'}</button>
  </fieldset>;
}

function Greeting({ date, name, summary }: { date: Date; name: string; summary: string }) {
  const uiLabel = useWorkspaceLabel();
  const hour = Number(clock.format(date).slice(0, 2));
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  return (
    <div className="personal">
      <div>
        <div className="eyeline">{date.toLocaleDateString('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long' })}</div>
        <h2>{uiLabel(greeting)}{name && ', ' + name}</h2>
        <div className="outstanding">{uiLabel(summary)}</div>
      </div>
      <div className="river" aria-hidden="true">
        <svg className="sky" viewBox="0 0 330 122" preserveAspectRatio="xMaxYMax meet" aria-hidden="true">
       <circle cx="263" cy="54" r="29" fill="#f5ac69"/>
       <g className="birds" fill="none" strokeLinecap="round" strokeWidth="1.1"><path d="M214 30q6-1 9 4 1-5 9-6m-14 13q4 0 6 3 3-4 6-4m-64 26q4 0 6 3 2-6 8-5"/></g>
       <path d="M0 105l67-12 12 3 12-4 65 2 28-8 17 1 38-16 20-5 30 1 41-13v68H0z" fill="#cdbb97" opacity=".42"/>
       <path fill="#bd8461" opacity=".77" d="M60 110v-9h13v-4h20v4h19v-7h5v-4h17v9h12v-7h16v-4h6v-3h16v10h10v-7h13V74h8v12h12v-6h6v-9l3-14 2 14v4q9-19 20 0v-8l3-14 2 14v17h18V68h16v-5h15v17h6V56h12v59z"/>
       <g fill="#47766f">
        <path d="M0 112l75-6 19-1 26-6 11-2 2 5 10-6 8 1 6-4 10 1 5-5 10 2 6-4 9 5 9-2 7 3 11-2 5 4 16-6 7 3 14-4 12 3 9-8 13 5 7-4 23-1v28z"/>
        <path d="M278 93q4-25 1-53h10q-3 32 2 53zm1-54-3-8 1-3h14l1 3-3 8zm0-13 1-4h3l1-16 1 16h3l2 4z"/>
        <path d="M180 96l1-15 1 15zm21-6V65l4-5v30zM316 87V62l-8-2 4-4 5 4-2-8 6 4 6-3-4 7 6 2-8 1-2 24z"/>
       </g>
       <path d="M0 110l330-12v24H0z" fill="#92b9ad"/>
       <path d="M20 117l60-2m73-6h17m44-4h56m-144 14h39m80-6h54m-28 5h24m-99-1h15" stroke="#f4e7cf" strokeWidth="1.6"/>
       <path d="M192 110l-11-37 27 33zm-4-1-14-25 2 21z" fill="#fff9e8"/><path d="M170 109l45-1-9 5h-28z" fill="#584e46"/>
      </svg>
      </div>
    </div>
  );
}

interface DayProps {
  userId: string;
  today: string;
  workingDays?: number[];
  now: Date;
  stages: StageMap;
  currency: string;
  deals: SalesDeal[];
  dealsUnavailable?: boolean;
}

interface Draft extends CompletionDraft {
  note?: string;
  date?: string;
  version?: number;
}

export function MyDay({ today: dealToday, workingDays, userId, now, stages, currency, deals, dealsUnavailable }: DayProps) {
  const uiLabel = useWorkspaceLabel();
  const today = localDay(now);
  const name = useAuthStore((s) => s.displayName?.trim().split(/\s+/)[0] || '');
  const canCreateTask = useAuthStore((s) => s.hasPermission('activities:create'));
  const canEditTask = useAuthStore((s) => s.hasPermission('activities:update'));
  const canAssignTask = useAuthStore((s) => s.hasPermission('activities:update:team'));
  const canEditDeal = useAuthStore((s) => s.hasPermission('deals:update'));
  const canAddNote = useAuthStore((s) => s.hasPermission('notes:create'));
  const [activeId, setActiveId] = useState('');
  const [followUpScheduled, setFollowUpScheduled] = useState(false);
  const [lastDone, setLastDone] = useState<Activity>();
  const [changes, setChanges] = useState<Record<string, Draft>>({});
  const [moved, setMoved] = useState('');
  const [assigned, setAssigned] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  // Development sessions can have a non-CUID identity. Never pass it to
  // the CUID-only owner filter. Still enforce the exact owner below.
  const ownerId = process.env.NODE_ENV === 'development' && userId.includes('@') ? undefined : userId;
  const tasks = useActivities({ ownerId, type: 'TASK', limit: 100 }, { allPages: true });
  const updateTask = useUpdateActivity();
  const complete = useCompleteActivity();
  const updateDeal = useUpdateDeal();
  const createNote = useCreateNote();

  const myOpen = deals.filter((d) => d.ownerId === userId && d.status === 'OPEN');
  const mine = myOpen.filter(d => d.currency === currency);
  const owned = (tasks.isError || tasks.isPlaceholderData ? [] : tasks.data?.data ?? []).filter((a) => a.ownerId === userId && a.type === 'TASK' && a.status !== 'CANCELLED');
  const agenda = useDayAgenda(userId, owned, now);
  const extraItems = agenda.flatMap(group => group.items);
  const cadenceTaskIds = new Set(extraItems.map(item => item.step?.activity?.id));
  const open = owned.filter(t => pending(t) && !cadenceTaskIds.has(t.id));
  const late = open.filter(t => t.dueDate && dueDay(t) < today).length;
  const due = open.filter(t => t.dueDate && dueDay(t) === today).length;
  const ar = useContext(NavigationLocale) === 'ar';
  const kinds = ar
    ? { task: 'مهمة', meeting: 'اجتماع', call: 'مكالمة', step: 'خطوة متابعة', reply: 'رد غير مقروء', approval: 'طلب موافقة', lead: 'تأخر التواصل الأول', deal: 'إغلاق الصفقة' }
    : { task: 'Task', meeting: 'Meeting', call: 'Call', step: 'Cadence', reply: 'Unread reply', approval: 'Approval', lead: 'First touch overdue', deal: 'Deal close' };
  const queue = orderDay([
    ...extraItems,
    ...myOpen.filter(d => closeDay(d) && closeDay(d) <= dealToday).map((d): AgendaItem => ({
      kind: 'deal', id: 'deal-' + d.id, title: d.name, detail: companyName(d) + ' · ' + d.currency, at: closeDay(d),
      target: { dealId: d.id }, href: '/deals/' + d.id,
    })),
    ...open.map((task): Work => ({ kind: 'task', id: task.id, title: task.subject, at: task.dueDate || '', priority: task.priority, task })),
  ], now);
  const selected = queue.find(item => item.id === activeId) ?? queue[0];
  const active = selected?.kind === 'task' ? selected.task : undefined;
  const extra = selected?.kind === 'task' ? undefined : selected;
  function advance(id: string) {
    setActiveId(queue.find(item => item.id !== id)?.id ?? '');
  }
  const loadedDeal = deals.find((d) => d.id === active?.dealId);
  const linkedDeal = useDeal(loadedDeal || dealsUnavailable ? '' : active?.dealId || '');
  const deal = dealsUnavailable || linkedDeal.isError || linkedDeal.isPlaceholderData ? undefined : loadedDeal ?? linkedDeal.data;
  const linkedContact = useContact(active?.contactId || '');
  const contact = linkedContact.isError || linkedContact.isPlaceholderData ? undefined : linkedContact.data;
  const draft: Draft = active ? changes[active.id] ?? {} : {};
  const followUp = draft.followUp;
  const date = draft.date ?? (deal ? closeDay(deal) : '');
  const note = draft.note ?? '';
  const link = active?.dealId ? '/deals/' + active.dealId : '/tasks';
  const entity = active?.dealId ? { dealId: active.dealId }
    : active?.contactId ? { contactId: active.contactId }
    : active?.accountId ? { accountId: active.accountId }
    : active?.leadId ? { leadId: active.leadId } : null;
  const summary = tasks.isLoading ? 'Loading follow-ups…' : tasks.isError ? 'Follow-ups unavailable'
    : late || due ? late + ' ' + uiLabel('overdue') + ' · ' + due + ' ' + uiLabel('due today') : 'No follow-ups due today';

  function edit(value: Draft) {
    if (!active) return;
    setActiveId(active.id);
    setNotice('Unsaved edits');
    setError('');
    setChanges((prev) => ({ ...prev, [active.id]: { ...prev[active.id], ...value } }));
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!active || saving) return;
    const finish = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'complete';
    const payload = finish && canEditTask && completionPayload(active.id, draft, now, canCreateTask);
    if (!finish && (draft.outcome || followUp)) return;
    if (finish && !payload) {
      setError(!draft.outcome ? 'Choose a task outcome before completing.' : 'Enter a subject and a valid future callback time in the customer’s time zone.');
      return;
    }
    setSaving(true);
    setNotice('');
    setError('');
    let failedAction = 'save the close date';
    // Save each field separately so a retry never duplicates a note if
    // the subsequent completion request fails.
    const remaining = { ...draft };
    try {
      if (deal && date && date !== closeDay(deal) && canEditDeal && deal.status === 'OPEN') {
        await updateDeal.mutateAsync({ id: deal.id, data: { expectedCloseDate: new Date(date).toISOString(), version: draft.version ?? deal.version } });
        delete remaining.date;
        delete remaining.version;
      }
      if (note.trim() && entity && canAddNote) {
        failedAction = 'save the shared note';
        await createNote.mutateAsync({ ...entity, content: note.trim(), mentions: [], isPinned: false });
        delete remaining.note;
      }
      if (payload) {
        failedAction = 'complete the task';
        await complete.mutateAsync(payload);
        setMoved('');
        setLastDone(active);
        setFollowUpScheduled(!!followUp);
        advance(active.id);
      }
      setChanges((prev) => ({ ...prev, [active.id]: {} }));
      if (!finish) setNotice('Saved');
    } catch {
      setChanges((prev) => ({ ...prev, [active.id]: remaining }));
      setError('Could not ' + failedAction + (followUp
        ? '. Check Tasks for an existing follow-up before changing the time. Retry with the original details.'
        : '. Check your changes and retry.'));
    } finally {
      setSaving(false);
    }
  }

  async function reassign(ownerId: string) {
    if (!active || saving || !canEditTask || !canAssignTask || !active.updatedAt || Object.keys(draft).length) return;
    setSaving(true);
    setActiveId(active.id);
    setError('');
    setAssigned('');
    try {
      const changed = await updateTask.mutateAsync({id: active.id, data: { ownerId }, updatedAt: active.updatedAt});
      if (changed.id !== active.id || changed.ownerId !== ownerId) throw new Error('Unconfirmed handoff');
      setAssigned(active.subject);
      setNotice('');
      advance(active.id);
    } catch {
      setError(ar ? 'تعذر تأكيد الإسناد. تحقق من المسؤول وصلاحيات الفريق.' : 'Could not confirm reassignment. Check the current owner and team access before retrying.');
    } finally {
      setSaving(false);
    }
  }

  async function undo() {
    if (!lastDone || saving || !canEditTask) return;
    setSaving(true);
    setError('');
    try {
      await updateTask.mutateAsync({ id: lastDone.id, data: { status: lastDone.status, outcome: lastDone.outcome || '', endDate: lastDone.endDate ?? null } });
      setActiveId(lastDone.id);
      setLastDone(undefined);
      setNotice('');
    } catch {
      setError('Could not reopen the task. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Greeting date={now} name={name} summary={uiLabel(summary)} />
      <div className={'dayGrid' + (active || extra ? '' : ' finished')}>
        <section className="schedule">
          <div className="ln apart">
            <h2>{uiLabel("Follow-ups")}</h2>
            <span className="small completion">{owned.filter(isComplete).length} {uiLabel("of")} {owned.length} {uiLabel("done")}</span>
          </div>
          {tasks.isLoading ? <Skeleton className="m-4 h-24" />
            : tasks.isError ? <button className="m-4 text-primary" onClick={() => void tasks.refetch()}>{uiLabel("Retry loading tasks")}</button>
            : !open.length && <p className="quiet">{owned.length ? 'All loaded follow-ups complete.' : 'No follow-ups scheduled.'}</p>}
          {moved && <p role="status" className="px-4 text-sm">{uiLabel("Rescheduled")} · {moved}</p>}
          {assigned && <p role="status" className="px-4 text-sm">{ar ? 'تمت إعادة الإسناد' : 'Reassigned'} · {assigned}</p>}
          {lastDone && canEditTask && <div className="lastAction">
            <span role="status">{uiLabel("Completed ·")} {lastDone.subject}{followUpScheduled && ' · Follow-up scheduled. Undo reopens the original task only.'}</span>
            <button className="undoTask" onClick={() => void undo()} disabled={saving}>{uiLabel("Undo")}</button>
          </div>}
          {error && <p role="alert" className="px-4 pt-2 text-error">{error}</p>}
          <div className="ln apart flex-wrap gap-2">
            <h3 className="agendaHeading">{ar ? 'حسب الأولوية' : 'Priority order'} · {queue.length}</h3>
            <button type="button" className="py-2 text-sm font-semibold text-primary" disabled={saving || queue.length < 2}
              onClick={() => {
                setActiveId(queue[(queue.indexOf(selected!) + 1) % queue.length]!.id);
                setNotice(''); setError('');
              }}>{ar ? 'العنصر التالي' : 'Next item'}</button>
          </div>
          {agenda.map(group => group.error ? (
            <p key={group.name} className="px-4 py-2 text-xs text-error">{uiLabel(group.name)} · {uiLabel("Could not load all items.")} <button className="underline" onClick={group.retry}>{uiLabel("Retry")}</button></p>
          ) : group.loading ? <p className="px-4 text-xs" key={group.name}>{uiLabel(group.name)}…</p> : null)}
          {queue.map(item => {
            const task = item.kind === 'task' ? item.task : undefined;
            const related = task?.dealId ? deals.find(d => d.id === task.dealId) : undefined;
            const label = related ? companyName(related) : item.title;
            const day = !item.at || item.at.length === 10 ? item.at : localDay(new Date(item.at));
            const when = day === today && item.at.length > 10 ? clock.format(new Date(item.at)) : dateLabel(day);
            return (
              <button key={item.id} className="taskLine" aria-pressed={item.id === selected?.id}
                disabled={saving} onClick={() => { setActiveId(item.id); setNotice(''); setError(''); }}>
                <CompanyMark name={label} size={26} className="mark" />
                <span><b>{label}</b><span className="small">{[kinds[item.kind], item.priority && uiLabel(item.priority), related && item.title].filter(Boolean).join(' · ')}</span></span>
                {day && <time dateTime={item.at}>{when}</time>}
              </button>
            );
          })}
          {agenda.map(group => 'empty' in group && !group.loading && !group.error && !group.items.length &&
            <p key={group.name} className="px-4 py-2 text-xs text-on-surface-variant">{uiLabel(group.empty)}</p>)}
          <Link className="block px-4 pt-3 text-xs font-semibold text-primary hover:underline" href="/tasks">
            {uiLabel('View all tasks')}
          </Link>
        </section>
        {extra && <section key={extra.id} className="taskDetail">
          {extra.step ? <StepPane step={extra.step} onDone={() => advance(extra.id)} /> :
            <>
              <div className="ln who">
                <div><h2>{extra.title}</h2><span className="small">{kinds[extra.kind]}</span> {extra.at && <time dateTime={extra.at} className="small">{extra.at.length === 10 ? dateLabel(extra.at) : new Date(extra.at).toLocaleString()}</time>}</div>
                <Link className="end p-2 text-primary" href={extra.href} aria-label={uiLabel("Open original")}><ArrowUpRight size={18} /></Link>
              </div>
              {extra.detail && <p className="message">{extra.detail}</p>}
              {extra.approvalId ? <AgendaReview requestId={extra.approvalId} userId={userId} /> : <OutreachActions target={extra.target} />}
            </>}
        </section>}
        {active && (
          <section className="taskDetail">
            <div className="ln who">
              <CompanyMark name={deal ? companyName(deal) : active.subject} size={37} />
              <div>
                <h2>{deal ? companyName(deal) : active.subject}</h2>
                <div className="small">{deal ? [deal.name, deal.amount == null ? '—' : deal.currency + ' ' + amount(Number(deal.amount)), stages.get(deal.stageId)?.name].filter(Boolean).join(' · ') : active.priority}</div>
              </div>
              <Link className="end p-2 text-primary" href={link} aria-label={active.dealId ? 'Open deal' : 'Open tasks'}><ArrowUpRight size={18} /></Link>
            </div>
            {(contact?.firstName || active.description) && (
              <div className="message">
                {contact?.firstName && <Link href={'/contacts/' + contact.id} className="ln">
                  <OwnerMark name={contact.firstName + ' ' + contact.lastName} size={32} />
                  <span><strong>{contact.firstName} {contact.lastName}</strong><span className="small block">{contact.jobTitle}</span></span>
                </Link>}
                {active.description && <p className="whitespace-pre-wrap">{active.description}</p>}
              </div>
            )}
            {(!active.dealId || !dealsUnavailable) && <OutreachActions key={active.id} target={active} />}
            {canEditTask && canAssignTask && active.updatedAt && (active as Activity & {entityType?: string}).entityType !== 'COACHING' &&
              <TaskHandoff key={active.id + active.updatedAt} task={active} disabled={saving || !!Object.keys(draft).length}
                assign={owner => void reassign(owner)} />}
            {canEditTask && <TaskSchedule key={active.id} task={active} disabled={saving} now={now}
              setBusy={setSaving} onSaved={due => {
                setNotice('');
                setError('');
                setMoved(active.subject + ' · ' + new Date(due).toLocaleString());
                advance(active.id);
              }} />}
            <form onSubmit={(e) => void save(e)} className="taskForm">
              {deal?.status === 'OPEN' && <div className="ln dueEdit">
                <label><CalendarDays size={15} />{uiLabel("Close date")}
                  <input type="date" value={date} required={!!deal.expectedCloseDate} disabled={!canEditDeal || saving}
                    onChange={(e) => edit({ date: e.target.value, version: draft.version ?? deal.version })} />
                </label>
                <span className="flag">{closeWarning(date, dealToday, workingDays)}</span>
              </div>}
              <div><span className="small">{uiLabel("Current task")}</span><p>{active.subject}</p></div>
              {canEditTask && <TaskOutcome draft={draft} edit={edit} disabled={saving} canCreate={canCreateTask}
                tomorrow={offset(dealToday, 1)} subject={active.subject} />}
              {entity && canAddNote && <label>{uiLabel("Shared record note")}
                <textarea rows={2} maxLength={10000} disabled={saving} placeholder={uiLabel("Add context for your team…")} value={note} onChange={(e) => edit({ note: e.target.value })} />
              </label>}
              <div className="ln taskTools">
                <span role="status" className="small saved">{saving ? 'Saving…' : notice || (Object.keys(draft).length ? 'Unsaved edits' : '')}</span>
                {!followUp && !draft.outcome && <button type="submit" className="saveTask" disabled={saving || !Object.keys(draft).length}>{uiLabel("Save")}</button>}
                {canEditTask && <button className="ln rounded-lg bg-primary px-3 py-2 font-semibold text-on-primary" type="submit" name="complete" disabled={saving}>
                  <Check size={16} />{followUp ? 'Complete and schedule' : 'Mark done'}
                </button>}
              </div>
            </form>
          </section>
        )}
      </div>
      {!dealsUnavailable && <Link className="mine ln" href={registerUrl(currency, userId)}>
        <span>{uiLabel("My open pipeline")}</span><b>{dealCount(mine.length)} · {mine.some(d => d.amount == null) ? '—' : currency + ' ' + amount(total(mine))}</b><ArrowUpRight size={16} />
      </Link>}
    </>
  );
}
