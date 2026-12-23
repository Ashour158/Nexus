'use client';

import { useState } from 'react';

type Action = 'accept' | 'reject';
type Decision = 'accepted' | 'rejected';

export function QuoteDecision({ token, version, previous, reference }: {
  token: string; version: number; reference: string; previous?: Decision | null;
}) {
  const [choice, setChoice] = useState<Action | null>(previous ? (previous === 'accepted' ? 'accept' : 'reject') : null);
  const [phase, setPhase] = useState<'ready' | 'sending' | 'pending' | 'confirmed' | 'unknown' | 'changed'>(previous ? 'pending' : 'ready');
  const [signerName, setSignerName] = useState('');
  const [signerTitle, setSignerTitle] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [signedAt, setSignedAt] = useState<string | null>(null);

  async function respond(action: Action) {
    setChoice(action);
    setPhase('sending');
    const acceptTimestamp =
      action === 'accept' ? (signedAt ?? new Date().toISOString()) : null;
    if (acceptTimestamp && !signedAt) setSignedAt(acceptTimestamp);
    try {
      const res = await fetch('/api/portal/' + encodeURIComponent(token), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          version,
          ...(action === 'accept'
            ? {
                ...(signerName.trim() ? { signerName: signerName.trim() } : {}),
                ...(signerTitle.trim() ? { signerTitle: signerTitle.trim() } : {}),
                ...(acceptTimestamp ? { signedAt: acceptTimestamp } : {}),
              }
            : rejectionReason.trim()
              ? { reason: rejectionReason.trim() }
              : {}),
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
    <div className="w-full space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="text-xs text-on-surface-variant">Signer Full Name (Optional)</span>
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
      <label className="block space-y-1">
        <span className="text-xs text-on-surface-variant">Note or Rejection Reason (Optional)</span>
        <input
          type="text"
          value={rejectionReason}
          onChange={(e) => setRejectionReason(e.target.value)}
          placeholder="Optional feedback for the sales team"
          className="w-full rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="rounded-md bg-success px-4 py-2 text-sm font-medium text-white"
          onClick={() => void respond('accept')}
        >
          Accept Quote
        </button>
        <button
          type="button"
          className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium"
          onClick={() => void respond('reject')}
        >
          Reject Quote
        </button>
      </div>
    </div>
  );

  return (
    <div role="status" className="flex w-full flex-wrap items-center gap-3 rounded-md bg-surface-container p-3 text-sm">
      {phase === 'sending' && 'Sending your decision…'}
      {phase === 'confirmed' && (choice === 'accept' ? `Quote accepted${signerName.trim() ? ` by ${signerName.trim()}` : ''}.` : 'Quote rejected.')}
      {phase === 'confirmed' && <span>Reference {reference}. Save this for your records.</span>}
      {phase === 'pending' && `Your ${decision} was recorded. Confirmation from Finance is pending.`}
      {phase === 'unknown' && 'We could not confirm your response. Retry the same decision or check with your contact.'}
      {phase === 'changed' && <>The quote may have changed or expired. <button className="underline" onClick={() => window.location.reload()}>Reload quote</button></>}
      {(phase === 'pending' || phase === 'unknown') && choice && (
        <button className="font-semibold text-primary underline" onClick={() => void respond(choice)}>Retry {decision}</button>
      )}
    </div>
  );
}


