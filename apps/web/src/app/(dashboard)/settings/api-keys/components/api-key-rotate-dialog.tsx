'use client';

import { useState } from 'react';
import { Loader2, RotateCw, X } from 'lucide-react';
import type { ApiToken } from '@/hooks/use-api-keys';

/**
 * Rotation with a grace window.
 *
 * A rotation issues a new secret immediately. The old one keeps working until
 * the grace window ends, which is what lets a customer deploy the new secret
 * without a gap; set it to zero to cut the old secret off at once.
 */

const GRACE_CHOICES = [
  { seconds: 0, label: 'Immediately' },
  { seconds: 900, label: '15 minutes' },
  { seconds: 3600, label: '1 hour' },
  { seconds: 86400, label: '24 hours' },
];

export function ApiKeyRotateDialog({
  token,
  busy,
  onCancel,
  onConfirm,
}: {
  token: ApiToken;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (graceSeconds: number) => void;
}) {
  const [grace, setGrace] = useState(3600);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-on-surface/50 p-4">
      <div className="w-full max-w-md rounded-2xl border border-outline-variant bg-surface p-6 shadow-2xl">
        <div className="flex items-start justify-between">
          <h2 className="flex items-center gap-2 text-lg font-semibold text-on-surface">
            <RotateCw className="h-4 w-4" /> Rotate “{token.name}”
          </h2>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close"
            className="rounded-lg p-1.5 text-on-surface-variant hover:bg-surface-container-highest"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="mt-2 text-sm text-on-surface-variant">
          A new secret is issued now. The current one stops working when the grace window ends, so
          the integration has time to pick up the new value.
        </p>
        <label className="mt-4 block text-xs font-medium uppercase tracking-wide text-on-surface-variant">
          Old secret stops working
        </label>
        <select
          value={grace}
          onChange={(event) => setGrace(Number(event.target.value))}
          className="mt-1 w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
        >
          {GRACE_CHOICES.map((choice) => (
            <option key={choice.seconds} value={choice.seconds}>
              {choice.label}
            </option>
          ))}
        </select>
        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-outline-variant px-3 py-2 text-sm text-on-surface-variant hover:bg-surface-container-highest"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm(grace)}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-surface disabled:opacity-60"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
            Rotate token
          </button>
        </div>
      </div>
    </div>
  );
}
