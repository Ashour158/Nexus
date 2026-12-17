'use client';

import { useEffect } from 'react';
import { RefreshCw } from 'lucide-react';
import { NexusMark } from '@/components/ui/nexus-mark';
import './globals.css';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[Global Error]', error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <div className="access-page">
          <div className="access-form space-y-4">
            <div className="public-brand"><NexusMark /> nexus</div>
            <h1 className="text-xl font-semibold text-on-surface">
              Something went wrong
            </h1>
            <p className="text-sm text-on-surface-variant">
              Please try again. If the problem continues, share the error ID with your administrator.
            </p>
            {error.digest ? (
              <p className="font-mono text-xs text-on-surface-variant">
                Error ID: {error.digest}
              </p>
            ) : null}
            <button
              onClick={reset}
              className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary hover:bg-primary/90"
            >
              <RefreshCw className="h-4 w-4" /> Try again
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
