'use client';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import type { RFQ } from '@/hooks/use-rfqs';

const descriptions: Record<string,string> = {
  SUBMIT_FOR_REVIEW: 'Submitted for review', START_REVIEW: 'Review started',
  RETURN_FOR_CHANGES: 'Returned to request owner', RECORD_RESPONSE: 'Response recorded',
  MARK_READY_FOR_QUOTE: 'Ready to quote', CONVERT_TO_QUOTE: 'Converted to quote', CANCEL: 'Cancelled',
};

export function RfqReview({ rfq }: { rfq: RFQ }) {
  const [note, setNote] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [items, setItems] = useState(rfq.lineItems ?? []);
  const qc = useQueryClient();
  const canEdit = useAuthStore(s => s.hasPermission('quotes:update'));
  const change = useMutation({
    mutationFn: async (action: 'review' | 'return' | 'respond' | 'revise' | 'ready' | 'cancel') => {
      const path = '/rfqs/' + rfq.id;
      if (action === 'revise') {
        await apiClients.finance.patch(path, {
          lineItems: items.map(item => ({ ...item, quantity: Number(item.quantity), unitPrice: Number(item.unitPrice) })),
          internalNotes: [rfq.internalNotes, 'Revision · ' + note.trim()].filter(Boolean).join('\n'),
        });
      } else {
        await apiClients.finance.post(path + '/' + action, action === 'cancel' ? { reason: reason.trim() }
          : action === 'return' ? { reason: note.trim() }
          : action === 'respond' ? { summary: note.trim() } : {});
      }
    },
    onSuccess: () => {
      setCancelling(false);
      setReason('');
      setNote('');
      return qc.invalidateQueries({ queryKey: ['rfqs'] });
    },
  });
  const draft = rfq.status === 'DRAFT';
  const review = rfq.status === 'REVIEWING';
  return <section className="space-y-3 rounded-lg border p-4">
    <h2 className="font-semibold">Review history</h2>
    <ol className="space-y-1 text-sm">{rfq.history?.map(step => <li key={step.id}>
      {new Date(step.createdAt).toLocaleString()} · {descriptions[step.action] ?? step.action} · {step.actorId}
    </li>)}</ol>
    {rfq.vendorResponses?.map((entry,i) => <p key={i}>Response · {entry.summary} · {entry.recordedById}</p>)}
    {canEdit && rfq.status === 'SENT' && <Button disabled={change.isPending} onClick={() => change.mutate('review')}>Start review</Button>}
    {canEdit && (draft || review) && <fieldset disabled={change.isPending} className="space-y-2">
      {draft && items.map((row,index) => <div key={index} className="flex flex-wrap items-center gap-2">
        <span>{row.description || row.productId}</span>
        {(['quantity','unitPrice'] as const).map(field => <label key={field}>
          {field === 'quantity' ? 'Quantity' : 'Unit price'}
          <input type="number" min={field === 'quantity' ? 1 : 0} step="any" className="ml-2 w-32 rounded border p-2"
            value={row[field]} onChange={e => setItems(items.map((item,i) => i === index ? { ...item, [field]: Number(e.target.value) } : item))}/>
        </label>)}
      </div>)}
      <textarea aria-label="Review note" className="w-full rounded border p-2" value={note} onChange={e => setNote(e.target.value)}
        placeholder={draft ? 'Describe your revision before saving and resubmitting' : 'Reason for return or supplier response'} />
      <div className="flex gap-2">
        {draft ? <Button disabled={!note.trim() || items.some(i => i.quantity <= 0 || i.unitPrice < 0)} onClick={() => change.mutate('revise')}>Save revision</Button>
          : <><Button variant="secondary" disabled={!note.trim()} onClick={() => change.mutate('return')}>Return for changes</Button>
            <Button disabled={!note.trim()} onClick={() => change.mutate('respond')}>Record response</Button></>}
      </div>
    </fieldset>}
    {canEdit && review && <Button variant="secondary" disabled={change.isPending || !!note.trim()}
      onClick={() => change.mutate('ready')}>Mark ready without supplier response</Button>}
    {canEdit && ['DRAFT', 'SENT', 'REVIEWING', 'RESPONDED'].includes(rfq.status) && (
      cancelling ? <fieldset className="space-y-2" disabled={change.isPending}>
        <label className="block text-sm">Cancellation reason
          <textarea className="block w-full rounded border p-2" maxLength={4000} value={reason}
            onChange={event => setReason(event.target.value)}/>
        </label>
        <p>Cancelled requests cannot be submitted or converted into quotes.</p>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => { setCancelling(false); setReason(''); }}>Keep request</Button>
          <Button disabled={!reason.trim()} onClick={() => change.mutate('cancel')}>Confirm cancellation</Button>
        </div>
      </fieldset> : <Button variant="secondary" disabled={change.isPending} onClick={() => setCancelling(true)}>Cancel request</Button>
    )}
    {change.error && <p role="alert">{change.error.message}</p>}
  </section>;
}
