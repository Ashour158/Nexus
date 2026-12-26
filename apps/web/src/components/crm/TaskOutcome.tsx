'use client';

import { useContext } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { CallbackFields, callbackInstant, defaultTime, type CallbackTime } from './CallbackTime';

const outcomes = {
  FULFILLED: ['Work delivered', 'تم إنجاز العمل'],
  CONNECTED: ['Reached customer', 'تم التواصل مع العميل'],
  NO_ANSWER: ['No answer', 'لم يرد العميل'],
  CALLBACK_REQUESTED: ['Customer requested a callback', 'طلب العميل معاودة الاتصال'],
  MEETING_BOOKED: ['Meeting booked', 'تم تحديد موعد اجتماع'],
  NOT_INTERESTED: ['Not interested', 'غير مهتم'],
} as const;

export function outcomeLabel(value: string, arabic: boolean) {
  return Object.hasOwn(outcomes, value) ? outcomes[value as keyof typeof outcomes][arabic ? 1 : 0] : value;
}

export interface CompletionDraft {
  outcome?: string;
  followUp?: { requestId: string; subject: string; day: string } & CallbackTime;
}

export function completionPayload(id: string, draft: CompletionDraft, now: Date, canCreate: boolean) {
  const { outcome, followUp } = draft;
  if (!outcome || !Object.hasOwn(outcomes, outcome)) return null;
  if (!followUp) return outcome === 'CALLBACK_REQUESTED' ? null : { id, outcome };
  const dueDate = callbackInstant(followUp.day, followUp);
  if (!canCreate || !followUp.subject.trim() || !dueDate || Date.parse(dueDate) <= now.getTime()) return null;
  return { id, outcome, followUp: {
    requestId: followUp.requestId, subject: followUp.subject.trim(), dueDate, timeZone: followUp.zone,
  } };
}

export function TaskOutcome({ draft, edit, disabled, canCreate, tomorrow, subject }: {
  draft: CompletionDraft;
  edit: (value: CompletionDraft) => void;
  disabled: boolean;
  canCreate: boolean;
  tomorrow: string;
  subject: string;
}) {
  const ar = useContext(NavigationLocale) === 'ar';
  const { followUp, outcome } = draft;
  const callback = outcome === 'CALLBACK_REQUESTED';
  const field = 'block mt-1 w-full rounded border border-outline-variant bg-surface p-2 text-sm';
  function schedule(title: string) {
    return { requestId: crypto.randomUUID(), day: tomorrow, ...defaultTime(), subject: title.slice(0, 200) };
  }
  return <fieldset disabled={disabled} className="grid min-w-0 gap-3 text-sm">
    <label>{ar ? 'نتيجة المهمة' : 'Task outcome'}
      <select className={field} value={outcome ?? ''} onChange={event => {
        const value = event.target.value;
        const needsCall = value === 'CALLBACK_REQUESTED' || value === 'NO_ANSWER';
        edit({ outcome: value, followUp: followUp ?? (needsCall && canCreate
          ? schedule((ar ? 'معاودة الاتصال · ' : 'Call back · ') + subject) : undefined) });
      }}>
        <option value="">{ar ? 'اختر النتيجة' : 'Choose an outcome'}</option>
        {Object.keys(outcomes).map(code => <option value={code} key={code}
          disabled={code === 'CALLBACK_REQUESTED' && !canCreate}>{outcomeLabel(code, ar)}</option>)}
      </select>
    </label>
    {canCreate && (followUp ? <>
      <label>{ar ? 'مهمة المتابعة' : 'Follow-up task'}
        <input className={field} type="text" required maxLength={200} value={followUp.subject}
          onChange={e => edit({ followUp: { ...followUp, subject: e.target.value } })} />
      </label>
      <label>{ar ? 'تاريخ الاستحقاق' : 'Due date'}
        <input className={field} type="date" required value={followUp.day}
          onChange={e => edit({ followUp: { ...followUp, day: e.target.value } })} />
      </label>
      <CallbackFields day={followUp.day} value={followUp} disabled={disabled}
        change={value => edit({ followUp: { ...followUp, ...value } })} />
      {!callback && <button type="button" className="justify-self-start text-primary underline"
        onClick={() => edit({ followUp: undefined })}>{ar ? 'إزالة المتابعة' : 'Remove follow-up'}</button>}
    </> : <button type="button" className="justify-self-start text-primary underline"
      onClick={() => edit({ followUp: schedule('') })}>{ar ? 'جدولة متابعة' : 'Schedule a follow-up'}</button>)}
  </fieldset>;
}
