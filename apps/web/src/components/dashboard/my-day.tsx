import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { OutreachActions } from '@/components/crm/OutreachActions';
import { StepPane } from '@/components/cadences/DueStepsQueue';
import { CallbackFields, callbackInstant, defaultTime, type CallbackTime } from '../crm/CallbackTime';
import { useDayAgenda, dueDay, localDay, timeZone } from './day-agenda';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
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
  amount, closeDay, closeWarning, companyName, compareDates, dateLabel, dealCount,
  isComplete, offset, pending, registerUrl, total, type SalesDeal, type StageMap,
} from './sales-model';

const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });

function groupOf(task: Activity, today: string) {
  const day = dueDay(task);
  if (!day) return 'No due date';
  if (day < today) return 'Overdue';
  if (day === today) return 'Today';
  if (day === offset(today, 1)) return 'Tomorrow';
  return 'Later';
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
  now: Date;
  stages: StageMap;
  currency: string;
  deals: SalesDeal[];
}

interface Draft {
  followUp?: { requestId: string; subject: string; day: string } & CallbackTime;
  note?: string;
  date?: string;
  version?: number;
}

export function MyDay({ userId, now, stages, currency, deals }: DayProps) {
  const uiLabel = useWorkspaceLabel();
  const today = localDay(now);
  const name = useAuthStore((s) => s.displayName?.trim().split(/\s+/)[0] || '');
  const canCreateTask = useAuthStore((s) => s.hasPermission('activities:create'));
  const canEditTask = useAuthStore((s) => s.hasPermission('activities:update'));
  const canEditDeal = useAuthStore((s) => s.hasPermission('deals:update'));
  const canAddNote = useAuthStore((s) => s.hasPermission('notes:create'));
  const [activeId, setActiveId] = useState('');
  const [followUpScheduled, setFollowUpScheduled] = useState(false);
  const [lastDone, setLastDone] = useState<Activity>();
  const [changes, setChanges] = useState<Record<string, Draft>>({});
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

  const mine = deals.filter((d) => d.currency === currency && d.ownerId === userId && d.status === 'OPEN');
  const owned = (tasks.data?.data ?? []).filter((a) => a.ownerId === userId && a.type === 'TASK' && a.status !== 'CANCELLED');
  const agenda = useDayAgenda(userId, owned, now);
  const extraItems = agenda.flatMap(group => group.items);
  const cadenceTaskIds = new Set(extraItems.map(item => item.step?.activity?.id));
  const open = owned.filter(t => pending(t) && !cadenceTaskIds.has(t.id)).sort((a, b) => compareDates(a.dueDate, b.dueDate));
  const groups = ['Overdue', 'Today', 'Tomorrow', 'Later', 'No due date']
    .map((name) => ({ name, items: open.filter((t) => groupOf(t, today) === name) }));
  const late = groups[0]!.items.length;
  const due = groups[1]!.items.length;
  const selectedTask = open.find(a => a.id === activeId);
  const extra = extraItems.find(item => item.id === activeId) ?? (!selectedTask && !late && !due ? extraItems[0] : undefined);
  const active = extra ? undefined : selectedTask || groups[1]!.items[0] || open[0];
  const loadedDeal = deals.find((d) => d.id === active?.dealId);
  const linkedDeal = useDeal(loadedDeal ? '' : active?.dealId || '');
  const deal = loadedDeal ?? linkedDeal.data;
  const { data: contact } = useContact(active?.contactId || '');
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
    setNotice('Unsaved edits');
    setError('');
    setChanges((prev) => ({ ...prev, [active.id]: { ...prev[active.id], ...value } }));
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!active || saving) return;
    const finish = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'complete';
    const instant = followUp && callbackInstant(followUp.day, followUp);
    if (followUp && (!finish || !followUp.subject.trim() || !instant || Date.parse(instant) <= now.getTime())) {
      setError('Enter a subject and a valid future callback time in the customer’s time zone.');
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
      if (finish && canEditTask) {
        failedAction = 'complete the task';
        await complete.mutateAsync({
          id: active.id, outcome: active.outcome || 'Completed from My day',
          followUp: followUp && {
            requestId: followUp.requestId, subject: followUp.subject.trim(),
            dueDate: instant!, timeZone: followUp.zone,
          },
        });
        setLastDone(active);
        setFollowUpScheduled(!!followUp);
        const next = open[(open.indexOf(active) + 1) % open.length];
        setActiveId(next?.id || '');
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

  async function undo() {
    if (!lastDone || saving) return;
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
          {lastDone && <div className="lastAction">
            <span role="status">{uiLabel("Completed ·")} {lastDone.subject}{followUpScheduled && ' · Follow-up scheduled. Undo reopens the original task only.'}</span>
            <button className="undoTask" onClick={() => void undo()} disabled={saving}>{uiLabel("Undo")}</button>
          </div>}
          {error && <p role="alert" className="px-4 pt-2 text-error">{error}</p>}
          {agenda.map(group => (
            <div key={group.name}>
              <h3 className="agendaHeading">{group.name} · {group.items.length}
                {!!group.refreshed && <small className="ml-2 font-normal">{uiLabel("Updated")} {new Date(group.refreshed).toLocaleTimeString()}</small>}</h3>
              {group.error && <p className="px-4 py-2 text-xs text-error">{uiLabel("Could not load all items.")} <button className="underline" onClick={group.retry}>{uiLabel("Retry")}</button></p>}
              {!group.items.length && !group.error && <p className="px-4 py-2 text-xs text-on-surface-variant">
                {group.loading ? 'Loading…' : group.empty}
              </p>}
              {group.items.map(item => (
                <button key={item.id} className="taskLine" aria-pressed={item.id === extra?.id}
                  disabled={saving} onClick={() => { setActiveId(item.id); setNotice(''); setError(''); }}>
                  <CompanyMark name={item.title} size={26} className="mark" />
                  <span><b>{item.title}</b><span className="small">{item.detail}</span></span>
                  <time dateTime={item.at}>{localDay(new Date(item.at)) === today ? clock.format(new Date(item.at)) : dateLabel(localDay(new Date(item.at)))}</time>
                </button>
              ))}
            </div>
          ))}
          {groups.map(({ name, items }) => items.length > 0 && (
            <div key={name}>
              <h3 className={'agendaHeading' + (name === 'Overdue' ? ' late' : '')}>{name}</h3>
              {items.map((task) => {
                const related = deals.find((d) => d.id === task.dealId);
                const label = related ? companyName(related) : task.subject;
                const showTime = name === 'Today' || name === 'Tomorrow';
                return (
                  <button key={task.id} className="taskLine" aria-pressed={task.id === active?.id}
                    disabled={saving} onClick={() => { setActiveId(task.id); setNotice(''); setError(''); }}>
                    <CompanyMark name={label} size={26} className="mark" />
                    <span><b>{label}</b><span className="small">{related ? task.subject : task.priority}</span></span>
                    {task.dueDate && <time dateTime={task.dueDate}>{showTime ? clock.format(new Date(task.dueDate)) : dateLabel(dueDay(task))}</time>}
                  </button>
                );
              })}
            </div>
          ))}
          <Link className="block px-4 pt-3 text-xs font-semibold text-primary hover:underline" href="/tasks">
            {(tasks.data?.total ?? 0) > 100 ? 'Latest 100 shown · View all tasks' : 'View all tasks'}
          </Link>
        </section>
        {extra && <section key={extra.id} className="taskDetail">
          {extra.step ? <StepPane step={extra.step} onDone={() => setActiveId(extraItems.find(i => i.step && i.id !== extra.id)?.id || '')} /> :
            <>
              <div className="ln who">
                <div><h2>{extra.title}</h2><time dateTime={extra.at} className="small">{new Date(extra.at).toLocaleString()}</time></div>
                <Link className="end p-2 text-primary" href={extra.href} aria-label={uiLabel("Open original")}><ArrowUpRight size={18} /></Link>
              </div>
              {extra.detail && <p className="message">{extra.detail}</p>}
              <OutreachActions target={extra.target} />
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
            <OutreachActions key={active.id} target={active} />
            <form onSubmit={(e) => void save(e)} className="taskForm">
              {deal?.status === 'OPEN' && <div className="ln dueEdit">
                <label><CalendarDays size={15} />{uiLabel("Close date")}
                  <input type="date" value={date} required={!!deal.expectedCloseDate} disabled={!canEditDeal || saving}
                    onChange={(e) => edit({ date: e.target.value, version: draft.version ?? deal.version })} />
                </label>
                <span className="flag">{closeWarning(date, today)}</span>
              </div>}
              <div><span className="small">{uiLabel("Current task")}</span><p>{active.subject}</p></div>
              {canEditTask && canCreateTask && (
                followUp ? (
                  <fieldset className="grid gap-2 border-t border-outline-variant pt-3">
                    <label>{uiLabel("Follow-up task")}
                      <input type="text" required maxLength={200} disabled={saving} value={followUp.subject}
                        onChange={e => edit({ followUp: { ...followUp, subject: e.target.value } })} />
                    </label>
                    <label>{uiLabel("Due date")}
                      <input type="date" required value={followUp.day} disabled={saving}
                        onChange={e => edit({ followUp: { ...followUp, day: e.target.value } })} />
                    </label>
                    <CallbackFields day={followUp.day} value={followUp} disabled={saving}
                      change={value => edit({ followUp: { ...followUp, ...value } })} />
                    <button type="button" className="justify-self-start text-primary underline" disabled={saving}
                      onClick={() => edit({ followUp: undefined })}>{uiLabel("Remove follow-up")}</button>
                  </fieldset>
                ) : (
                  <button type="button" className="justify-self-start text-primary underline" disabled={saving}
                    onClick={() => edit({ followUp: { requestId: crypto.randomUUID(), day: offset(today, 1), ...defaultTime(), subject: '' } })}>
                    {uiLabel("Schedule a follow-up")}
                  </button>
                )
              )}
              {entity && canAddNote && <label>{uiLabel("Shared record note")}
                <textarea rows={2} maxLength={10000} disabled={saving} placeholder={uiLabel("Add context for your team…")} value={note} onChange={(e) => edit({ note: e.target.value })} />
              </label>}
              <div className="ln taskTools">
                <span role="status" className="small saved">{saving ? 'Saving…' : notice || (Object.keys(draft).length ? 'Unsaved edits' : '')}</span>
                {!followUp && <button type="submit" className="saveTask" disabled={saving || !Object.keys(draft).length}>{uiLabel("Save")}</button>}
                {canEditTask && <button className="ln rounded-lg bg-primary px-3 py-2 font-semibold text-on-primary" type="submit" name="complete" disabled={saving}>
                  <Check size={16} />{followUp ? 'Complete and schedule' : 'Mark done'}
                </button>}
              </div>
            </form>
          </section>
        )}
      </div>
      <Link className="mine ln" href={registerUrl(currency, userId)}>
        <span>{uiLabel("My open pipeline")}</span><b>{dealCount(mine.length)} · {mine.some(d => d.amount == null) ? '—' : currency + ' ' + amount(total(mine))}</b><ArrowUpRight size={16} />
      </Link>
    </>
  );
}
