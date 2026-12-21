'use client';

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
      notify.success('Invoice correction recorded');
    },
    onError: (error: Error) => notify.error('Could not post correction', error.message),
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
      <h2 className="font-semibold">Credits and reversals</h2>
      {history.isPending && <p role="status">Checking credits…</p>}
      {history.isError && <p role="alert">Unable to load corrections.</p>}
      {rows.map(c => <p key={c.id}>
        {c.reference} · {c.reversalOf ? 'Reversal' : 'Credit'} for line {c.lineIndex + 1} · {formatCurrency(c.amount, invoice.currency)}
        {' '}including tax of {formatCurrency(c.taxAmount, invoice.currency)} · {c.reason}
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
          <p>Credits reduce the outstanding balance by the full line amount including tax. No cash is refunded.</p>
          <div className="grid gap-2 md:grid-cols-3">
            <label>Correction
              <select required name="target" className="block w-full rounded border bg-surface p-2">
                <option value="">Choose a line or reversal</option>
                {available.map(({ line, i }) => <option key={i} value={'line:' + i}>
                  Credit {i + 1} · {line.productName ?? line.description}
                </option>)}
                {active.map(row => <option key={row.id} value={row.id}>Reverse {row.reference}</option>)}
              </select>
            </label>
            <label>Reference<input className="block w-full rounded border bg-surface p-2" required maxLength={120} name="reference" /></label>
            <label>Reason<input className="block w-full rounded border bg-surface p-2" required minLength={3} maxLength={500} name="reason" /></label>
          </div>
          <Button type="submit" disabled={action.isPending}>Post correction</Button>
        </form>
      )}
      {history.isSuccess && !rows.length && <p>No credits recorded.</p>}
    </section>
  );
}
