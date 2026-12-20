'use client';

import { useState } from 'react';

type Action = 'accept' | 'reject';
type Decision = 'accepted' | 'rejected';

export function QuoteDecision({ token, version, previous }: {
  token: string; version: number; previous?: Decision | null;
}) {
  const [choice, setChoice] = useState<Action | null>(previous ? (previous === 'accepted' ? 'accept' : 'reject') : null);
  const [phase, setPhase] = useState<'ready' | 'confirm-accept' | 'confirm-reject' | 'sending' | 'pending' | 'confirmed' | 'unknown' | 'changed'>(previous ? 'pending' : 'ready');
  const [signerName, setSignerName] = useState('');
  const [signerTitle, setSignerTitle] = useState('');
  const [attested, setAttested] = useState(false);
  const [rejectionReason, setRejectionReason] = useState('');

  async function respond(action: Action) {
    setChoice(action);
    setPhase('sending');
    try {
      const res = await fetch('/api/portal/' + encodeURIComponent(token), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          version,
          ...(action === 'accept'
            ? {
                signerName: signerName.trim() || undefined,
                signerTitle: signerTitle.trim() || undefined,
                signedAt: new Date().toISOString(),
              }
            : { reason: rejectionReason.trim() || undefined }),
        }),
      });
      if (res.status === 409 || res.status === 404) {
        setPhase('changed');
      } else if (!res.ok) {
        setPhase('unknown');
      } else {
        setPhase((await res.json()).confirmed === true ? 'confirmed' : 'pending');
      }
    } catch {
      setPhase('unknown');
    }
  }

  const decision = choice === 'accept' ? 'acceptance' : 'rejection';
  if (phase === 'ready') return (
    <>
      <button
        type="button"
        className="rounded-md bg-success px-4 py-2 text-sm font-medium text-white"
        onClick={() => setPhase('confirm-accept')}
      >
        Accept &amp; Sign Quote
      </button>
      <button
        type="button"
        className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium"
        onClick={() => setPhase('confirm-reject')}
      >
        Reject Quote
      </button>
    </>
  );

  if (phase === 'confirm-accept') return (
    <div className="w-full space-y-3 rounded-lg border border-outline-variant bg-surface p-4 text-sm">
      <p className="font-semibold text-on-surface">Electronic Quote Acceptance</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="text-xs text-on-surface-variant">Full Name (Required)</span>
          <input
            type="text"
            value={signerName}
            onChange={(e) => setSignerName(e.target.value)}
            placeholder="e.g. Jane Doe"
            className="w-full rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm"
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-on-surface-variant">Job Title (Optional)</span>
          <input
            type="text"
            value={signerTitle}
            onChange={(e) => setSignerTitle(e.target.value)}
            placeholder="e.g. VP of Procurement"
            className="w-full rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm"
          />
        </label>
      </div>
      <label className="flex items-start gap-2 text-xs text-on-surface-variant">
        <input
          type="checkbox"
          checked={attested}
          onChange={(e) => setAttested(e.target.checked)}
          className="mt-0.5"
        />
        <span>I confirm that I am authorized to accept and electronically sign this quote on behalf of my organization.</span>
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!signerName.trim() || !attested}
          onClick={() => void respond('accept')}
          className="rounded-md bg-success px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          Confirm &amp; Accept Quote
        </button>
        <button
          type="button"
          onClick={() => setPhase('ready')}
          className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium"
        >
          Cancel
        </button>
      </div>
    </div>
  );

  if (phase === 'confirm-reject') return (
    <div className="w-full space-y-3 rounded-lg border border-outline-variant bg-surface p-4 text-sm">
      <p className="font-semibold text-on-surface">Decline Quote</p>
      <label className="block space-y-1">
        <span className="text-xs text-on-surface-variant">Reason (Optional)</span>
        <textarea
          rows={2}
          value={rejectionReason}
          onChange={(e) => setRejectionReason(e.target.value)}
          placeholder="Let the sales team know what needs to change..."
          className="w-full rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void respond('reject')}
          className="rounded-md bg-error px-4 py-2 text-sm font-medium text-white"
        >
          Confirm Rejection
        </button>
        <button
          type="button"
          onClick={() => setPhase('ready')}
          className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium"
        >
          Cancel
        </button>
      </div>
    </div>
  );

  return (
    <div role="status" className="flex w-full flex-wrap items-center gap-3 rounded-md bg-surface-container p-3 text-sm">
      {phase === 'sending' && 'Sending your decision…'}
      {phase === 'confirmed' && (choice === 'accept' ? `Quote accepted${signerName.trim() ? ` by ${signerName.trim()}` : ''}.` : 'Quote rejected.')}
      {phase === 'pending' && `Your ${decision} was recorded. Confirmation from Finance is pending.`}
      {phase === 'unknown' && 'We could not confirm your response. Retry the same decision or check with your contact.'}
      {phase === 'changed' && <>The quote may have changed or expired. <button className="underline" onClick={() => window.location.reload()}>Reload quote</button></>}
      {(phase === 'pending' || phase === 'unknown') && choice && (
        <button className="font-semibold text-primary underline" onClick={() => void respond(choice)}>Retry {decision}</button>
      )}
    </div>
  );
}

