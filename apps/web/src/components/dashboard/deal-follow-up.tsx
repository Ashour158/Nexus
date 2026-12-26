'use client';

import { useContext, useState } from 'react';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useActivities, useCreateActivity } from '@/hooks/use-activities';

type Props = { dealId: string; action: string; source: string; urgent: boolean; expanded?: boolean };

export function DealFollowUp(props: Props) {
  const ownerId = useAuthStore(s => s.userId);
  const canSchedule = useAuthStore(s => s.hasPermission('activities:create') && s.hasPermission('activities:read'));
  if (!ownerId || !canSchedule || !props.action || !props.dealId) return null;
  return <Schedule key={JSON.stringify([ownerId,props.dealId,props.source,props.action,props.urgent])}
    {...props} ownerId={ownerId} />;
}

function Schedule({dealId, source, action, urgent, ownerId, expanded}: Props & {ownerId: string}) {
  const [open,setOpen] = useState(!!expanded);
  const [attempt, setAttempt] = useState<{requestKey:string;dueDate:string} | null>(null);
  const ar = useContext(NavigationLocale) === 'ar';
  const t = (en: string, arabic: string) => ar ? arabic : en;
  const prior = useActivities({type:'TASK',dealId,ownerId,limit:100}, {enabled:open,allPages:true});
  const create = useCreateActivity();
  const tasks = prior.data?.data.filter(task => task.customFields?.priorityAction === source &&
    task.status !== 'CANCELLED') ?? [];
  const existing = tasks.find(task => !['DONE','COMPLETED'].includes(task.status));
  const taskId = existing?.id ?? create.data?.id;
  const schedule = () => {
    // Preserve the exact request on retry, including the due instant.
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const request = attempt ?? {requestKey:crypto.randomUUID(),dueDate:tomorrow.toISOString()};
    setAttempt(request);
    create.mutate({...request,ownerId,dealId,type:'TASK',subject:action.slice(0,200),
      priority:urgent ? 'HIGH' : 'NORMAL', customFields:{priorityAction:source},attendees:[]});
  };
  return <div className="text-sm" aria-live="polite">
    {!open ? <button type="button" className="text-primary underline" onClick={()=>setOpen(true)}>
      {t('Review follow-up','مراجعة المتابعة')}</button>
    : prior.isError ? <button type="button" className="text-primary underline" onClick={()=>void prior.refetch()}>
      {t('Could not check existing tasks. Retry','تعذر التحقق من المهام. أعد المحاولة')}</button>
    : prior.isFetching || !prior.data ? t('Checking tasks…','جار التحقق من المهام…')
    : taskId ? <Link className="text-primary underline" href={'/tasks?taskId='+encodeURIComponent(taskId)}>
      {t('View scheduled follow-up','عرض المتابعة المجدولة')}</Link>
    : tasks.length && !source.startsWith('inspection/') ? <Link className="underline" href={'/deals/'+encodeURIComponent(dealId)}>
      {t('Follow-up completed. Review the next step','اكتملت المتابعة. راجع الخطوة التالية')}</Link>
    : <button type="button" disabled={create.isPending} className="rounded-md border border-primary px-3 py-2 text-primary"
        onClick={schedule}>
        {create.isPending ? t('Scheduling…','جار الجدولة…') : attempt ? t('Retry scheduling','إعادة المحاولة') :
          t('Create a task for tomorrow','إنشاء مهمة للغد') + ' · ' + action}
      </button>}
    {create.isError && !taskId && <p role="alert">{t('Could not confirm the task. Retry this request.',
      'تعذر تأكيد إنشاء المهمة. أعد المحاولة.')}</p>}
  </div>;
}
