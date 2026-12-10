'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';

/**
 * The one render that shows a token secret.
 *
 * The plaintext arrives from a create or rotate response, lives in the parent's
 * state, and is cleared when this panel closes. It is deliberately not copied
 * into any cache, toast, URL or log, and the clipboard write is the only place
 * it leaves the page.
 */

export interface ApiKeySecretPanelProps {
  title: string;
  token: string;
  note?: string;
  onDismiss: () => void;
}

export function ApiKeySecretPanel({ title, token, note, onDismiss }: ApiKeySecretPanelProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      // Clipboard unavailable (insecure context): the value is selectable above.
    }
  }

  return (
    <div className="rounded-2xl border border-success/40 bg-success/10 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="flex items-center gap-2 text-sm font-semibold text-success">
            <Check className="h-4 w-4" /> {title}
          </p>
          <p className="mt-1 text-xs text-success/80">
            Copy it now. This secret is shown once and cannot be retrieved again; if it is lost,
            rotate the token to get a new one.
          </p>
          {note ? <p className="mt-1 text-xs text-success/80">{note}</p> : null}
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="rounded-lg p-1.5 text-success hover:bg-success/20"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <code className="flex-1 overflow-x-auto rounded-lg border border-success/30 bg-surface px-3 py-2 font-mono text-sm text-success">
          {token}
        </code>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-success/40 px-3 py-2 text-xs font-medium text-success hover:bg-success/20"
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}
