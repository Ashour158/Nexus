'use client';

import { useCallback, useContext, useRef, useState } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { TaskOutcome, completionPayload, type CompletionDraft } from './TaskOutcome';
import { VisitLocation } from './VisitLocation';
import { useCompleteActivity } from '@/hooks/use-activities';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { toDateInput } from '@/app/(dashboard)/tasks/task-time';

export function CompleteActivityDialog({ activity, canCreate, onClose }: {
  activity: { id: string; type: string; subject: string; customFields?: Record<string, unknown> };
  canCreate: boolean;
  onClose: (outcome?: string) => void;
}) {
  const ar = useContext(NavigationLocale) === 'ar';
  const [result, setResult] = useState<CompletionDraft>({});
  const [error, setError] = useState('');
  const complete = useCompleteActivity();
  const [brief,setBrief]=useState('');
  const [departure,setDeparture]=useState('');
  const visit = activity.customFields?.siteVisit === true;
  const submitting = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  const change = useCallback((open: boolean) => {
    if (!open && !submitting.current) close.current();
  }, []);
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);

  async function finish() {
    if (submitting.current) return;
    const payload = completionPayload(activity.id, result, new Date(), canCreate);
    if (!payload) {
      setError(ar ? 'اختر نتيجة وحدد موعد متابعة صالحًا عند الحاجة.' :
        'Choose an outcome and check the follow-up subject and future callback time.');
      return;
    }
    if (visit && payload.outcome==='FULFILLED' && (!activity.customFields?.visitStart || !departure.trim())) {
      setError('Check in first and provide a check-out location to finish a visit.'); return;
    }
    submitting.current = true;
    try {
      await complete.mutateAsync({...payload,...(brief.trim() && {brief:brief.trim()}),
        ...(visit && departure.trim() && {departure:departure.trim()})});
      onClose(payload.outcome);
    } catch {
      setError(ar ? 'تعذر تأكيد الحفظ. أعد المحاولة بنفس التفاصيل.' :
        'Could not confirm completion. Retry with the same details or refresh to check the activity.');
    } finally { submitting.current = false; }
  }

  return <Dialog open onOpenChange={change}>
    <DialogContent className="max-h-[90vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{activity.type === 'TASK' ? (ar ? 'إنهاء المهمة' : 'Complete task') : (ar ? 'إنهاء النشاط' : 'Complete activity')}</DialogTitle>
        <DialogDescription>{activity.subject}</DialogDescription>
      </DialogHeader>
      <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void finish(); }}>
        <TaskOutcome draft={result} disabled={complete.isPending} canCreate={canCreate}
          edit={patch => { setResult(prev => ({ ...prev, ...patch })); setError(''); }}
          tomorrow={toDateInput(tomorrow.toISOString()).slice(0, 10)} subject={activity.subject} />
        <label>{ar ? 'ملخص النتيجة' : 'Result brief'}<textarea className="block w-full rounded border bg-surface p-2" maxLength={2000}
          disabled={complete.isPending} value={brief} onChange={e=>setBrief(e.target.value)} /></label>
        {visit && <VisitLocation label="Check-out location" value={departure} change={setDeparture} disabled={complete.isPending}/>}
        {error && <p role="alert" className="text-sm text-error">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={complete.isPending}
            onClick={() => change(false)}>{ar ? 'إلغاء' : 'Cancel'}</Button>
          <Button type="submit" isLoading={complete.isPending}>
            {result.followUp ? (ar ? 'إنهاء وجدولة' : 'Complete and schedule') : (ar ? 'إنهاء' : 'Complete')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
