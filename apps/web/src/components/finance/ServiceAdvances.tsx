'use client';

import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { invoiceKeys, type Invoice } from '@/hooks/use-invoices';
import { apiClients } from '@/lib/api-client';
import { currencyDigits, formatCurrency } from '@/lib/currency';

const field = 'block w-full rounded border px-3 py-2 text-sm';
type Decision = 'VERIFIED' | 'CANCELLED';

export function ServiceAdvances({ invoice, actor, canReview }: {
  invoice: Invoice; actor: string | null | undefined; canReview: boolean;
}) {
  const client = useQueryClient();
  const [notice, setNotice] = useState('');
  const path = '/invoices/' + encodeURIComponent(invoice.id) + '/service-advances';
  const action = useMutation({
    mutationFn: ({ suffix, data }: { suffix: string; data: Record<string, string> }) =>
      apiClients.finance.post(path + suffix, data),
    onSettled: () => client.invalidateQueries({ queryKey: invoiceKeys.all }),
  });
  const rows = invoice.serviceAdvances;
  if (!rows || (invoice.status !== 'DRAFT' && !rows.length)) return null;
  const draft = invoice.status === 'DRAFT';
  const digits = currencyDigits(invoice.currency);
  const saving = action.isPending;
  async function save(form: HTMLFormElement, id?: string, decision?: Decision) {
    if (saving) return;
    const values = new FormData(form);
    const value = (name: string) => String(values.get(name) ?? '').trim();
    const data: Record<string, string> = {};
    if (id && decision) {
      if (value('reason').length < 3) return setNotice('Enter a review reason of at least three characters.');
      Object.assign(data, { decision, reason: value('reason') });
    } else {
      const received = new Date(value('receivedAt'));
      if (!Number.isFinite(received.valueOf()) || received.valueOf() > Date.now())
        return setNotice('Enter the local date and time the bank received the transfer.');
      const amount = value('amount');
      if (!/^\d+(\.\d+)?$/.test(amount) || !(Number(amount) > 0) || (amount.split('.')[1]?.length ?? 0) > digits)
        return setNotice('Enter a positive amount with up to ' + digits + ' decimal places.');
      Object.assign(data, { amount, reference: value('reference'), currency: invoice.currency, receivedAt: received.toISOString() });
    }
    setNotice('');
    try {
      await action.mutateAsync({ suffix: id ? '/' + encodeURIComponent(id) + '/decision' : '', data });
      form.reset();
      setNotice(id ? 'Review recorded.' : 'Deposit recorded. Another authorized colleague must verify it.');
    } catch {
      setNotice('Could not confirm this change. Check the current deposits and the original bank reference before retrying.');
    }
  }
  return <section className="space-y-3 rounded-lg border p-4 text-sm" aria-label="Bank deposits">
    <h2 className="font-semibold">Service deposits</h2>
    {draft && <p>Record only money already received by bank transfer. A second reviewer must verify it before issue. Issuing applies verified deposits to this invoice.</p>}
    {rows.map(row => <div key={row.id} className="space-y-2 border-t pt-3">
      <div className="flex flex-wrap justify-between gap-3">
        <strong>{row.reference} · {formatCurrency(Number(row.amount), row.currency)}</strong>
        <span>{new Date(row.receivedAt).toLocaleString()} · {row.status}</span>
      </div>
      {draft && ['PENDING','VERIFIED'].includes(row.status) && (actor === row.recordedBy || !actor || !canReview
        ? row.status === 'PENDING' && <p>Awaiting independent review</p>
        : <form className="flex flex-wrap items-end gap-2" onSubmit={e => {
          e.preventDefault();
          const decision = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
          if (decision === 'VERIFIED' || decision === 'CANCELLED') void save(e.currentTarget, row.id, decision);
        }}>
          <label className="grow">Review reason<input name="reason" minLength={3} maxLength={300} required className={field}/></label>
          {row.status === 'PENDING' && <Button type="submit" value="VERIFIED" disabled={saving}>Verify deposit</Button>}
          <Button type="submit" value="CANCELLED" variant="outline" disabled={saving}>Cancel deposit</Button>
        </form>)}
    </div>)}
    {draft && <form className="flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); void save(e.currentTarget); }}>
      <label className="grow">Bank reference<input className={field} name="reference" required minLength={4} maxLength={64} pattern={'[A-Za-z0-9._\\-]{4,64}'} /></label>
      <label>Amount ({invoice.currency})<input name="amount" required inputMode="decimal" className={field}/></label>
      <label>Received at (local time)<input name="receivedAt" required type="datetime-local" className={field}/></label>
      <Button type="submit" disabled={saving}>Record deposit</Button>
    </form>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
