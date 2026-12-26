'use client';

import { useContext, useRef, useState } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useRescheduleActivity } from '@/hooks/use-activities';
import { callbackInstant } from './CallbackTime';
import { toDateInput } from '@/app/(dashboard)/tasks/task-time';

type QueueTask = { id: string; dueDate: string | null; status: string; priority: string };

// Keep the next action in the current filtered list. Past due items come before
// upcoming work. Within each group prioritize urgency, then the earliest date.
export function nextAction<T extends QueueTask>(tasks: T[], current: string, now: number) {
  const weight: Record<string, number> = { URGENT: 4, HIGH: 3, NORMAL: 2, LOW: 1 };
  const time = (t: T) => t.dueDate ? Date.parse(t.dueDate) : Infinity;
  return tasks.filter(t => t.id !== current && ['PLANNED', 'TODO', 'IN_PROGRESS'].includes(t.status))
    .sort((a, b) => Number(time(b) <= now) - Number(time(a) <= now) ||
      (weight[b.priority] ?? 0) - (weight[a.priority] ?? 0) || time(a) - time(b))[0];
}

export function TaskSchedule({ task, disabled, onSaved, setBusy, now }: {
  task: QueueTask & { updatedAt?: string };
  disabled: boolean;
  onSaved: (due: string) => void;
  setBusy: (busy: boolean) => void;
  now?: Date;
}) {
  const ar = useContext(NavigationLocale) === 'ar';
  const schedule = useRescheduleActivity();
  const [target, setTarget] = useState('');
  const [retry, setRetry] = useState<{due:string; updatedAt?:string}>();
  const [failure, setFailure] = useState('');
  const inFlight = useRef(false);
  const date = () => (now ?? new Date()).getTime();
  const after = (mins: number) => new Date(Math.max(date(), task.dueDate ? Date.parse(task.dueDate) : 0) + mins * 60_000).toISOString();

  async function save(iso?: string) {
    if (disabled || inFlight.current) return;
    const [day, time] = target.split('T');
    const due = iso ?? retry?.due ?? callbackInstant(day ?? '', {
      time: time ?? '', zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    if (!due || (!retry && Date.parse(due) <= date())) {
      setFailure(ar ? 'اختر موعدًا جديدًا في المستقبل.' : 'Choose a different, valid future time.');
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setFailure('');
    try {
      await schedule.mutateAsync({ id: task.id, dueDate: due, updatedAt: retry ? retry.updatedAt : task.updatedAt });
      setRetry(undefined);
      setTarget('');
      onSaved(due);
    } catch {
      setRetry({due, updatedAt: retry ? retry.updatedAt : task.updatedAt});
      setTarget(toDateInput(due));
      setFailure(ar ? 'تعذر تأكيد التغيير. تحقق من الموعد قبل إعادة المحاولة.' :
        'Could not confirm this change. Check the due date before retrying.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (['CANCELLED','DONE','COMPLETED'].includes(task.status)) return null;
  return <fieldset disabled={disabled || schedule.isPending} className="flex min-w-0 flex-wrap items-end gap-3 text-sm">
    <legend className="mb-2 font-medium">{ar ? 'تأجيل المهمة' : 'Snooze task'}</legend>
    {[30,60].map(min => <button key={min} disabled={!!retry} type="button" className="rounded border border-outline-variant px-3 py-2"
      onClick={() => void save(after(min))}>+{min} {ar ? 'دقيقة' : 'min'}</button>)}
    <label className="min-w-0">{ar ? 'موعد جديد بالتوقيت المحلي' : 'New time (local)'}
      <input type="datetime-local" className="block w-full rounded border border-outline-variant bg-surface p-2"
        value={target} onChange={e => { setTarget(e.target.value); setRetry(undefined); setFailure(''); }} />
    </label>
    <button className="py-2 font-semibold text-primary" type="button" disabled={!target}
      onClick={() => void save()}>{ar ? 'تغيير الموعد' : 'Reschedule'}</button>
    {failure && <p role="alert" className="text-error">{failure}</p>}
  </fieldset>;
}
