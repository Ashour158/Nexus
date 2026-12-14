'use client';

import { useState } from 'react';

/**
 * Accept / Reject for a portal quote.
 *
 * These were plain HTML forms posting application/x-www-form-urlencoded to the
 * portal service. That service rejects form-encoded bodies on mutating routes by
 * policy (@nexus/service-utils input-guard), so a real click answered 415 and
 * the quote was never accepted or rejected. The portal page now posts JSON,
 * which is the only body type the platform accepts on a mutation.
 *
 * The decision is sent to the portal service rather than to this app, because
 * the token and the audit trail belong to it.
 */
export function QuoteDecision({
  token,
  decision,
  label,
  className,
}: {
  token: string;
  decision: 'accept' | 'reject';
  label: string;
  className: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  // Same-origin. next.config.mjs:102 rewrites /bff/portal/:path* to
  // portal-service:3022/:path*, so the decision rides
  // /bff/portal/portal/<token>/accept and lands on the service's
  // /portal/<token>/accept. The request never leaves this origin, so there is no
  // CORS preflight to allow and no public portal hostname to invent.
  const base = `/bff/portal/portal/${encodeURIComponent(token)}`;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${base}/${decision}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(decision === 'reject' ? { reason: 'Rejected from the portal page' } : {}),
      });
      const body = (await res.json().catch(() => ({}))) as { success?: boolean; error?: { message?: string } };
      if (!res.ok || body.success === false) {
        setError(body.error?.message ?? `The quote was not ${decision === 'accept' ? 'accepted' : 'rejected'} (${res.status}).`);
        return;
      }
      setDone(true);
      // Reload the portal page so the customer sees the new state rather than a
      // stale quote with a button they already pressed.
      window.location.assign(`/portal/${encodeURIComponent(token)}`);
    } catch {
      setError('We could not reach the portal service. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => void submit()}
        disabled={busy || done}
        className={`${className} disabled:opacity-60`}
        aria-busy={busy}
      >
        {busy ? (decision === 'accept' ? 'Accepting…' : 'Rejecting…') : label}
      </button>
      {error ? (
        <p role="alert" className="max-w-xs text-xs text-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
