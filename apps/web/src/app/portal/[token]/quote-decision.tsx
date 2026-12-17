'use client';

import { useState } from 'react';

type Action = 'accept' | 'reject';
type Decision = 'accepted' | 'rejected';

export function QuoteDecision({ token, version, previous }: {
  token: string; version: number; previous?: Decision | null;
}) {
  const [choice, setChoice] = useState<Action | null>(previous ? (previous === 'accepted' ? 'accept' : 'reject') : null);
  const [phase, setPhase] = useState<'ready' | 'sending' | 'pending' | 'confirmed' | 'unknown' | 'changed'>(previous ? 'pending' : 'ready');

  async function respond(action: Action) {
    setChoice(action);
    setPhase('sending');
    try {
      const res = await fetch('/api/portal/' + encodeURIComponent(token), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, version }),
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
      <button className="rounded-md bg-success px-4 py-2 text-sm font-medium text-white" onClick={() => void respond('accept')}>Accept Quote</button>
      <button className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium" onClick={() => void respond('reject')}>Reject Quote</button>
    </>
  );
  return (
    <div role="status" className="flex w-full flex-wrap items-center gap-3 rounded-md bg-surface-container p-3 text-sm">
      {phase === 'sending' && 'Sending your decision…'}
      {phase === 'confirmed' && (choice === 'accept' ? 'Quote accepted.' : 'Quote rejected.')}
      {phase === 'pending' && `Your ${decision} was recorded. Confirmation from Finance is pending.`}
      {phase === 'unknown' && 'We could not confirm your response. Retry the same decision or check with your contact.'}
      {phase === 'changed' && <>The quote may have changed or expired. <button className="underline" onClick={() => window.location.reload()}>Reload quote</button></>}
      {(phase === 'pending' || phase === 'unknown') && choice && (
        <button className="font-semibold text-primary underline" onClick={() => void respond(choice)}>Retry {decision}</button>
      )}
    </div>
  );
}
