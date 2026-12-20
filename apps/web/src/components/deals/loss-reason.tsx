'use client';

import { useState } from 'react';
import type { Stage } from '@nexus/shared-types';
import { Modal } from '@/components/ui/modal';

type Loss = { reason: string; detail?: string };
type PendingLoss = { count: number; submit: (loss: Loss) => void };

export function useLossReason() {
  const [pending, setPending] = useState<PendingLoss>();
  const [reopen, setReopen] = useState<{ stage: string; submit: () => void }>();
  function request(stage: Stage, count: number, submit: (loss?: Loss) => void, status?: string) {
    if (!stage.isWon && !stage.isLost && (status === 'WON' || status === 'LOST')) {
      setReopen({ stage: stage.name, submit });
      return;
    }
    if (stage.isLost) setPending({ count, submit });
    else submit();
  }
  const dialog = reopen ? <Modal open title="Reopen deal?" onClose={() => setReopen(undefined)}>
    <p className="text-sm">Moving to {reopen.stage} returns this deal to the open forecast. Any prior win and related commission will be reconciled.</p>
    <div className="mt-4 flex justify-end gap-4">
      <button type="button" onClick={() => setReopen(undefined)}>Cancel</button>
      <button type="button" className="rounded-md bg-primary px-4 py-2 text-on-primary" onClick={() => { setReopen(undefined); reopen.submit(); }}>Reopen deal</button>
    </div>
  </Modal> : pending && <LossReason {...pending} close={() => setPending(undefined)} />;
  return { request, dialog };
}

function LossReason({ count, submit, close }: PendingLoss & { close: () => void }) {
  const [reason, setReason] = useState('');
  const [detail, setDetail] = useState('');
  return (
    <Modal open onClose={close} title={count === 1 ? 'Mark deal lost' : 'Mark ' + count + ' deals lost'}>
      <form className="space-y-4 text-sm" onSubmit={event => {
        event.preventDefault();
        if (!reason.trim()) return;
        submit({ reason: reason.trim(), detail: detail.trim() || undefined });
        close();
      }}>
        {count > 1 && <p>The same reason will be recorded for all {count} deals.</p>}
        <label className="block">Loss reason
          <input className="mt-1 block w-full rounded-md border border-outline-variant bg-surface p-2" required
            maxLength={200} list="sales-loss-options" placeholder="Choose or enter a reason"
            value={reason} onChange={event => setReason(event.target.value)} />
        </label>
        <datalist id="sales-loss-options">
          {['Budget', 'Competitor', 'Timing', 'Product fit', 'No decision'].map(label => <option value={label} key={label} />)}
        </datalist>
        <label className="block">Details (optional)
          <textarea className="mt-1 block w-full rounded-md border border-outline-variant bg-surface p-2"
            maxLength={2000} value={detail} onChange={event => setDetail(event.target.value)} />
        </label>
        <div className="flex justify-end gap-3">
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" className="rounded-md bg-primary px-4 py-2 text-on-primary disabled:opacity-50"
            disabled={!reason.trim()}>Mark lost</button>
        </div>
      </form>
    </Modal>
  );
}
