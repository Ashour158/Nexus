'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { apiClients } from '@/lib/api-client';
import type { QuoteRevision } from '@/hooks/use-quotes';
import { formatDate } from '@/lib/format';

type Change = { field: string; from: unknown; to: unknown };
const terms = {
  name: 'Name', currency: 'Currency', paymentTerms: 'Payment terms', validUntil: 'Valid until',
  status: 'Status', approvalStatus: 'Approval', subtotal: 'Subtotal', discountAmount: 'Discount',
  taxAmount: 'Tax', total: 'Total', marginTotal: 'Margin', normalizedLines: 'Product lines',
  lineItems: 'Line items', items: 'Items', notes: 'Notes',
};
const money = new Set(['subtotal', 'discountAmount', 'taxAmount', 'total', 'marginTotal']);

function scalar(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function display(key: string, value: unknown, currency: unknown) {
  if (Array.isArray(value)) {
    return value.length ? <ol className="space-y-2">{value.map((item, i) => {
      const line = item && typeof item === 'object' ? item : {};
      const details = [
        scalar(line.productName || line.name || line.sku) || 'Line ' + (i + 1),
        scalar(line.quantity) && '× ' + scalar(line.quantity),
        scalar(line.unitPrice) && scalar(currency) + ' ' + scalar(line.unitPrice),
        scalar(line.discountPercent) && scalar(line.discountPercent) + '% off',
      ];
      return <li key={i}>{details.filter(Boolean).join(' · ')}</li>;
    })}</ol> : '—';
  }
  if (!scalar(value)) return '—';
  if (key === 'validUntil') return formatDate(scalar(value));
  return money.has(key) ? scalar(currency) + ' ' + scalar(value) : scalar(value);
}

export function RevisionComparison({ quoteId, revisions }: { quoteId: string; revisions: QuoteRevision[] }) {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const rows = [...revisions].sort((a, b) => b.version - a.version);
  const after = rows.find(row => row.id === to) ?? rows[0];
  const earlier = rows.filter(row => row.version < (after?.version ?? 0));
  const before = earlier.find(row => row.id === from) ?? earlier[0];
  const diff = useQuery({
    queryKey: ['quotes', quoteId, 'version-diff', before?.version, after?.version],
    enabled: open && !!before && !!after,
    queryFn: ({ signal }) => apiClients.quotes.get<{ changed: Change[] }>(
      '/quotes/' + encodeURIComponent(quoteId) + '/versions/' + before?.version + '/diff',
      { params: { against: after?.version }, signal },
    ),
    retry: false,
  });
  if (!after || !before) return null;
  const changes = new Map(diff.data?.changed.map(item => [item.field, item]));
  const fields = Object.entries(terms).filter(([key]) => {
    if (key === 'marginTotal') return before.snapshot[key] != null && after.snapshot[key] != null;
    return changes.has(key) || (money.has(key) && (before.snapshot[key] != null || after.snapshot[key] != null));
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant="secondary" type="button" onClick={() => setOpen(true)}>Compare revisions</Button>
      <DialogContent className="max-h-[85vh] max-w-3xl space-y-4 overflow-y-auto">
        <DialogTitle>Compare revisions</DialogTitle>
        <DialogDescription>Highlighted rows changed between the two saved versions.</DialogDescription>
        <div className="grid grid-cols-2 gap-3">
          <label>Earlier revision
            <select className="block w-full rounded border bg-surface p-2" value={before.id} onChange={e => setFrom(e.target.value)}>
              {earlier.map(row => <option value={row.id} key={row.id}>v{row.version}</option>)}
            </select>
          </label>
          <label>Later revision
            <select className="block w-full rounded border bg-surface p-2" value={after.id} onChange={e => setTo(e.target.value)}>
              {rows.slice(0, -1).map(row => <option value={row.id} key={row.id}>v{row.version}</option>)}
            </select>
          </label>
        </div>
        {diff.isLoading && <p role="status">Comparing revisions…</p>}
        {diff.isError && <p role="alert">Comparison failed. <button className="underline" onClick={() => void diff.refetch()}>Retry</button></p>}
        {diff.data && <>
          {!fields.some(([key]) => changes.has(key)) && <p>No visible changes to quote terms or products.</p>}
          <table className="w-full table-fixed text-start text-sm tabular-nums">
            <thead><tr><th>Terms</th><th>v{before.version}</th><th>v{after.version}</th></tr></thead>
            <tbody>{fields.map(([key, label]) => {
              const change = changes.get(key);
              return <tr key={key} className={change ? 'bg-primary-container/40' : 'border-t border-outline-variant'}>
                <th scope="row" className="p-2 text-start">{label}{change && <span className="sr-only"> changed</span>}</th>
                <td className="break-words p-2">{display(key, change ? change.from : before.snapshot[key], before.snapshot.currency)}</td>
                <td className="break-words p-2">{display(key, change ? change.to : after.snapshot[key], after.snapshot.currency)}</td>
              </tr>;
            })}</tbody>
          </table>
        </>}
        <Button type="button" variant="secondary" onClick={() => setOpen(false)}>Close</Button>
      </DialogContent>
    </Dialog>
  );
}
