'use client';

import { useState } from 'react';
import type { Stage } from '@nexus/shared-types';
import Link from 'next/link';
import { requirements, evidenceLabel } from './stage-requirements';
import { Modal } from '@/components/ui/modal';

type Loss = { reason: string; detail?: string };
type PendingLoss = { count: number; submit: (loss: Loss) => void };

export function useLossReason() {
  const [pending, setPending] = useState<PendingLoss>();
  const [reopen, setReopen] = useState<{ stage: string; submit: () => void }>();
  const [review, setReview] = useState<{ stage: Stage; id?: string; submit: () => void }>();
  function request(stage: Stage, count: number, submit: (loss?: Loss) => void, status?: string, id?: string, reviewed = false) {
    if (!reviewed && (id || count > 1) && requirements(stage).length) {
      setReview({ stage, id, submit: () => request(stage, count, submit, status, id, true) });
      return;
    }
    if (!stage.isWon && !stage.isLost && (status === 'WON' || status === 'LOST')) {
      setReopen({ stage: stage.name, submit });
      return;
    }
    if (stage.isLost) setPending({ count, submit });
    else submit();
  }
  const dialog = review ? <Modal open title={'Before moving to ' + review.stage.name} onClose={() => setReview(undefined)}>
    <p className="text-sm">Each deal must include these fields. Only a pipeline administrator can change the entry rules.</p>
    <ul className="my-3 list-inside list-disc">{requirements(review.stage).map(key => <li key={key}>{evidenceLabel(key)}</li>)}</ul>
    <div className="flex flex-wrap justify-end gap-4">
      <button type="button" onClick={() => setReview(undefined)}>Cancel</button>
      {review.id && <Link className="text-primary underline" href={'/deals/' + review.id + '/edit?stageId=' + encodeURIComponent(review.stage.id)}>Review and edit fields</Link>}
      <button type="button" className="rounded-md bg-primary px-4 py-2 text-on-primary" onClick={() => { setReview(undefined); review.submit(); }}>Continue</button>
    </div>
  </Modal> : reopen ? <Modal open title="Reopen deal?" onClose={() => setReopen(undefined)}>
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
