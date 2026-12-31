'use client';

import { useInvoiceLocale } from '@/components/finance/invoice-locale';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { invoiceKeys, type Invoice } from '@/hooks/use-invoices';
import { apiClients } from '@/lib/api-client';
import { currencyDigits, formatCurrency } from '@/lib/currency';

const field = 'block w-full rounded border px-3 py-2 text-sm';
type Decision = 'VERIFIED' | 'CANCELLED' | 'REFUND_PENDING' | 'REFUNDED';

export function ServiceAdvances({ invoice, actor, canReview, prework }: {
  invoice: Pick<Invoice,'id'|'currency'|'serviceAdvances'|'serviceBillingHold'> & {status:string}; prework?:boolean; actor: string | null | undefined; canReview: boolean;
}) {
  const { arabic, text, locale } = useInvoiceLocale();
  const client = useQueryClient();
  const [notice, setNotice] = useState('');
  const path = (prework ? '/orders/' : '/invoices/') + encodeURIComponent(invoice.id) + '/service-advances';
  const action = useMutation({
    mutationFn: ({ suffix, data }: { suffix: string; data: Record<string, string> }) =>
      apiClients.finance.post(path + suffix, data),
    onSettled: () => client.invalidateQueries({ queryKey: prework ? ['orders'] : invoiceKeys.all }),
  });
  const rows = invoice.serviceAdvances;
  if (!rows || (invoice.status !== 'DRAFT' && !rows.length)) return null;
  const cancelled = prework && invoice.status === 'CANCELLED';
  const draft = prework || invoice.status === 'DRAFT';
  const canRecord = prework ? ['CONFIRMED','FULFILLING','FULFILLED','CLOSED'].includes(invoice.status) : draft && !invoice.serviceBillingHold;
  const digits = currencyDigits(invoice.currency);
  const saving = action.isPending;
  async function save(form: HTMLFormElement, id?: string, decision?: Decision) {
    if (saving) return;
    const values = new FormData(form);
    const value = (name: string) => String(values.get(name) ?? '').trim();
    const data: Record<string, string> = {};
    if (id && decision) {
      if (value('reason').length < 3) return setNotice(text('Enter a review reason of at least three characters.'));
      if (decision === 'REFUND_PENDING') {
        const refunded = new Date(value('refundAt'));
        if (!Number.isFinite(refunded.valueOf()) || refunded.valueOf() > Date.now()) return setNotice(text('Check the refund date.'));
        Object.assign(data,{refundReference:value('refundReference'),refundAt:refunded.toISOString()});
      }
      Object.assign(data, { decision, reason: value('reason') });
    } else {
      const received = new Date(value('receivedAt'));
      if (!Number.isFinite(received.valueOf()) || received.valueOf() > Date.now())
        return setNotice(text('Enter the local date and time the bank received the transfer.'));
      const amount = value('amount');
      if (!/^\d+(\.\d+)?$/.test(amount) || !(Number(amount) > 0) || (amount.split('.')[1]?.length ?? 0) > digits)
        return setNotice(arabic ? 'أدخل مبلغًا موجبًا بعدد منازل عشرية لا يتجاوز ' + digits : 'Enter a positive amount with up to ' + digits + ' decimal places.');
      Object.assign(data, { amount, reference: value('reference'), currency: invoice.currency, receivedAt: received.toISOString() });
    }
    setNotice('');
    try {
      await action.mutateAsync({ suffix: id ? '/' + encodeURIComponent(id) + '/decision' : '', data });
      form.reset();
      setNotice(id ? text('Review recorded.') : text('Deposit recorded. Another authorized colleague must verify it.'));
    } catch {
      setNotice(text('Could not confirm this change. Check the current deposits and the original bank reference before retrying.'));
    }
  }
  return <section className="space-y-3 rounded-lg border p-4 text-sm" aria-label={text('Bank deposits')}>
    <h2 className="font-semibold">{text('Service deposits')}</h2>
    {cancelled ? <p role="status">{arabic
      ? 'أُلغي الطلب. راجع الحساب البنكي مع قسم المالية قبل رفض أي إيداع معلق أو تسجيل رد مبلغ مؤكد.'
      : 'Order cancelled. Reconcile with Finance before rejecting a pending entry or recording a verified bank refund.'}</p> : prework ? <p>{text('Record bank transfers against this accepted order before work starts. Verified deposits carry over to the draft invoice. This screen never transfers funds.')}</p> : canRecord && <p>{text('Record only money already received by bank transfer. A second reviewer must verify it before issue. Issuing applies verified deposits to this invoice.')}</p>}
    {rows.map(row => <div key={row.id} className="space-y-2 border-t pt-3">
      <div className="flex flex-wrap justify-between gap-3">
        <strong>{row.reference} · {formatCurrency(Number(row.amount), row.currency)}</strong>
        <span>{new Date(row.receivedAt).toLocaleString(locale)} · {text(row.status)}</span>
      </div>
      {row.refundReference && <p>{arabic ? 'استرداد' : 'Refund'} {row.refundReference} · {new Date(row.refundAt!).toLocaleString(locale)} · {row.refundReason}</p>}
      {draft && row.status === 'VERIFIED' && canReview && <details>
        <summary className="cursor-pointer">{text('Record a full refund')}</summary>
        <p>{text('Only record a refund already paid by the bank. A colleague must verify it.')}</p>
        <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();void save(e.currentTarget,row.id,'REFUND_PENDING');}}>
          <label>{text('Refund reference')}<input className={field} name="refundReference" required minLength={4} maxLength={64}/></label>
          <label>{text('Refunded at')}<input className={field} name="refundAt" type="datetime-local" required/></label>
          <label>{text('Reason')}<input className={field} name="reason" required minLength={3} maxLength={300}/></label>
          <Button disabled={saving} type="submit">{text('Record refund for review')}</Button>
        </form>
      </details>}
      {draft && ['PENDING','REFUND_PENDING'].includes(row.status) && (actor === (row.status === 'PENDING' ? row.recordedBy : row.refundRecordedBy) || !actor || !canReview
        ? <p>{text('Awaiting independent review')}</p>
        : <form className="flex flex-wrap items-end gap-2" onSubmit={e => {
          e.preventDefault();
          const decision = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
          if (decision === 'VERIFIED' || decision === 'CANCELLED' || decision === 'REFUNDED') void save(e.currentTarget, row.id, decision);
        }}>
          <label className="grow">{text('Review reason')}<input name="reason" minLength={3} maxLength={300} required className={field}/></label>
          {row.status === 'PENDING' && !cancelled && !invoice.serviceBillingHold && <Button type="submit" value="VERIFIED" disabled={saving}>{text('Verify deposit')}</Button>}
          {row.status === 'PENDING' ? <Button type="submit" value="CANCELLED" variant="outline" disabled={saving}>{text('Cancel deposit')}</Button>
            : <Button type="submit" value="REFUNDED" disabled={saving}>{text('Verify refund')}</Button>}
        </form>)}
    </div>)}
    {canRecord && <form className="flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); void save(e.currentTarget); }}>
      <label className="grow">{text('Bank reference')}<input className={field} name="reference" required minLength={4} maxLength={64} pattern={'[A-Za-z0-9._\\-]{4,64}'} /></label>
      <label>{text(text('Amount'))} ({invoice.currency})<input name="amount" required inputMode="decimal" className={field}/></label>
      <label>{text('Received at (local time)')}<input name="receivedAt" required type="datetime-local" className={field}/></label>
      <Button type="submit" disabled={saving}>{text('Record deposit')}</Button>
    </form>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
