'use client';

import { useState, type FormEvent } from 'react';
import { useCampaignExpense, type CampaignAttribution, type CampaignReturn } from '@/hooks/use-marketing';
import { currencies } from '@/lib/profile-options';
import { useAuthStore } from '@/stores/auth.store';
import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

export function ReturnRates({ rows }: {rows:CampaignReturn[]}) {
  return rows.length === 0 ? <>—</> : <>{rows.map(item => <div key={item.currency}>
    <bdi>{item.currency} {item.roiPercent === null ? '—' : item.roiPercent + '%'}</bdi>
  </div>)}</>;
}

export function CampaignExpenses({ data }: { data:CampaignAttribution }) {
  const { locale, explain } = useMarketingCopy();
  const t = (en:string, ar:string) => locale === 'ar' ? ar : en;
  const canEdit = useAuthStore(s => s.hasPermission('campaigns:update') && s.hasPermission('campaigns:read'));
  const mutation = useCampaignExpense(data.campaignId);
  const [reverse, setReverse] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const today = new Date().toISOString().slice(0,10);
  const style = 'block w-full rounded-md border border-outline-variant bg-surface p-2';
  const record = async (event:FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (key:string) => String(fields.get(key) ?? '').trim();
    const entry = reverse ? { reverse, reason:value('reason') } : {
      reference:value('reference'), amount:value('amount'), currency:value('currency'), incurredOn:value('incurredOn'),
    };
    setFeedback('');
    try {
      const result = await mutation.mutateAsync(entry);
      setFeedback(result.repeated ? t('Already recorded. No duplicate was created.', 'تم تسجيل العملية مسبقاً دون تكرار.')
        : reverse ? t('Expense reversed.', 'تم عكس المصروف.') : t('Expense recorded.', 'تم تسجيل المصروف.'));
      form.reset();
      setReverse(null);
    } catch { /* Render the mutation error and keep the values for retry. */ }
  };
  return <section className="space-y-3 border-t pt-3">
    <h3 className="font-semibold">{t('Actual expenses and return','المصروفات الفعلية والعائد')}</h3>
    <p>{t('ROI uses credited revenue less actual costs, divided by actual costs in the same currency. No exchange rates or planned budgets are applied.',
      'العائد هو الإيراد المنسوب ناقص التكاليف الفعلية مقسوماً على التكاليف الفعلية بنفس العملة. لا نطبق أسعار صرف أو ميزانيات مخططة.')}</p>
    {data.returns.map(item => <div key={item.currency} className="flex flex-wrap gap-3">
      <strong>{item.currency}</strong>
      <span>{t('Spent','الإنفاق')} <bdi>{item.cost}</bdi></span>
      {item.roiPercent === null ? <span>{t('Incomplete attribution or no matching revenue currency','بيانات الإسناد غير مكتملة أو لا توجد إيرادات بالعملة نفسها')}</span> : <>
        <span>{t('Credited','الإيراد')} <bdi>{item.credited}</bdi></span>
        <span>{t('Net','الصافي')} <bdi>{item.net}</bdi></span>
        <strong>{t('ROI','العائد')} <bdi>{item.roiPercent}%</bdi></strong>
      </>}
    </div>)}
    {!data.returns.length && <p>{t('Add an actual expense to measure return.', 'سجّل مصروفاً فعلياً لحساب العائد.')}</p>}
    {canEdit && !reverse && <form className="grid items-end gap-2 sm:grid-cols-2 lg:grid-cols-5" onSubmit={record}>
      <label>{t('Supplier / invoice / line','المورد / الفاتورة / البند')}
        <input className={style} name="reference" required maxLength={100} pattern=".*\S.*" /></label>
      <label>{t('Date (UTC)','التاريخ (UTC)')}
        <input className={style} type="date" name="incurredOn" required defaultValue={today} max={today} /></label>
      <label>{t('Currency','العملة')}
        <select className={style} name="currency" required defaultValue={data.deals && data.currency !== 'MIXED' ? data.currency : ''}>
          <option value="">{t('Choose currency','اختر العملة')}</option>
          {currencies.map(c => <option key={c.value} value={c.value}>{c.value}</option>)}
        </select></label>
      <label>{t('Amount','المبلغ')}
        <input className={style} name="amount" required inputMode="decimal" pattern="(0|[1-9][0-9]{0,14})(\.[0-9]{1,4})?" /></label>
      <button className="rounded-md bg-primary p-2 text-on-primary" disabled={mutation.isPending}>
        {t('Record expense','سجّل المصروف')}</button>
    </form>}
    <ul>{data.expenses.map(entry => <li className="flex flex-wrap items-center gap-3 border-t py-2" key={entry.id}>
      <bdi className="break-all">{entry.reference}</bdi>
      <time>{entry.incurredOn}</time>
      <bdi>{entry.currency} {entry.amount}</bdi>
      {entry.reversalReason ? <span>{t('Reversed','تم العكس')} · {entry.reversalReason}</span> :
        canEdit && (entry.id === reverse ? <form className="flex flex-wrap items-end gap-2" onSubmit={record}>
          <label>{t('Reason for reversal','سبب العكس')}
            <input className={style} name="reason" required maxLength={200} pattern=".*\S.*" /></label>
          <button disabled={mutation.isPending}>{t('Confirm reversal','تأكيد العكس')}</button>
          <button type="button" disabled={mutation.isPending} onClick={() => { mutation.reset(); setReverse(null); }}>
            {t('Cancel','إلغاء')}</button>
        </form> : <button className="text-primary underline" disabled={mutation.isPending || !!reverse}
          onClick={() => { setFeedback(''); mutation.reset(); setReverse(entry.id); }}>{t('Reverse expense','عكس المصروف')}</button>)}
    </li>)}</ul>
    {feedback && <p role="status">{feedback}</p>}
    {mutation.isError && <p role="alert">{explain(mutation.error)}</p>}
  </section>;
}
