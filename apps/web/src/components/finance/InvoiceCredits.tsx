'use client';

import { useInvoiceLocale } from '@/components/finance/invoice-locale';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { invoiceKeys, type Invoice } from '@/hooks/use-invoices';
import { apiClients } from '@/lib/api-client';
import { formatCurrency } from '@/lib/format';
import { notify } from '@/lib/toast';

type Credit = {
  id: string; reason: string; lineIndex: number; amount: string; taxAmount: string;
  reference: string; reversalOf: string | null;
};

export function InvoiceCredits({ invoice, canCorrect }: { invoice: Invoice; canCorrect: boolean }) {
  const { arabic, text } = useInvoiceLocale();
  const qc = useQueryClient();
  const path = '/invoices/' + encodeURIComponent(invoice.id) + '/credits';
  const history = useQuery({
    queryKey: [...invoiceKeys.detail(invoice.id), 'credits'],
    queryFn: () => apiClients.finance.get<Credit[]>(path),
  });
  const action = useMutation({
    mutationFn: (body: Record<string, unknown>) => apiClients.finance.post(path, body),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: invoiceKeys.all });
      notify.success(text('Invoice correction recorded'));
    },
    onError: (error: Error) => notify.error(text('Could not post correction'), error.message),
  });
  const rows = history.data ?? [];
  const active = rows.filter(c => !c.reversalOf && !rows.some(r => r.reversalOf === c.id));
  const available = (invoice.lineItems ?? []).map((line, i) => ({ line, i }))
    .filter(({ i }) => invoice.status !== 'PAID' && !active.some(c => c.lineIndex === i));
  const allowed = invoice.issuedAt && !invoice.externalInvoiceId && !invoice.submissionState &&
    !invoice.clearedAt && !Number(invoice.pendingChequeAmount) && !Number(invoice.withholdingAmount) &&
    ['SENT', 'PARTIAL', 'OVERDUE', 'PAID'].includes(invoice.status);
  return (
    <section className="space-y-3 rounded-lg border border-outline-variant bg-surface p-4 text-sm">
      <h2 className="font-semibold">{text('Credits and reversals')}</h2>
      {history.isPending && <p role="status">{text('Checking credits…')}</p>}
      {history.isError && <p role="alert">{text('Unable to load corrections.')}</p>}
      {rows.map(c => <p key={c.id}>
        {c.reference} · {arabic ? c.reversalOf ? 'قيد عكسي للبند' : 'إشعار دائن للبند' : (c.reversalOf ? 'Reversal' : 'Credit') + ' for line'} {c.lineIndex + 1} · {formatCurrency(c.amount, invoice.currency)}
        {arabic ? ' شاملة ضريبة قدرها ' : ' including tax of '}{formatCurrency(c.taxAmount, invoice.currency)} · {c.reason}
      </p>)}
      {canCorrect && history.isSuccess && allowed && (active.length + available.length > 0) && (
        <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const data = new FormData(form);
          const target = String(data.get('target'));
          const change = target.startsWith('line:') ? { lineIndex: Number(target.slice(5)) } : { reversalOf: target };
          action.mutate({ ...change, reference: data.get('reference'), reason: data.get('reason') },
            { onSuccess: () => form.reset() });
        }}>
          <p>{text('Credits reduce the outstanding balance by the full line amount including tax. No cash is refunded.')}</p>
          <div className="grid gap-2 md:grid-cols-3">
            <label>{text('Correction')}
              <select required name="target" className="block w-full rounded border bg-surface p-2">
                <option value="">{text('Choose a line or reversal')}</option>
                {available.map(({ line, i }) => <option key={i} value={'line:' + i}>
                  {arabic ? 'إشعار دائن' : 'Credit'} {i + 1} · {line.productName ?? line.description}
                </option>)}
                {active.map(row => <option key={row.id} value={row.id}>{arabic ? 'عكس' : 'Reverse'} {row.reference}</option>)}
              </select>
            </label>
            <label>{text('Reference')}<input className="block w-full rounded border bg-surface p-2" required maxLength={120} name="reference" /></label>
            <label>{text('Reason')}<input className="block w-full rounded border bg-surface p-2" required minLength={3} maxLength={500} name="reason" /></label>
          </div>
          <Button type="submit" disabled={action.isPending}>{text('Post correction')}</Button>
        </form>
      )}
      {history.isSuccess && !rows.length && <p>{text('No credits recorded.')}</p>}
    </section>
  );
}
