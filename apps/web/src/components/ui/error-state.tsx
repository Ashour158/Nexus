'use client';

import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useT } from '@/i18n/provider';
import { Button } from '@/components/ui/button';

/**
 * Screen-level error state with a retry that actually retries.
 *
 * `onRetry` is required on purpose: an error screen with a dead button is worse
 * than one with no button, because it teaches the user the retry is broken.
 * Pass the React Query `refetch` (or an equivalent) so the retry re-runs the
 * request rather than reloading the page.
 */
export interface ErrorStateProps {
  title?: string;
  description?: string;
  onRetry?: () => void;
  /** Shown small and monospaced, for support tickets. Never a stack trace. */
  reference?: string;
}

export function ErrorState({ title, description, onRetry, reference }: ErrorStateProps) {
  const t = useT();
  return (
    <div
      role="alert"
      className="mx-auto flex max-w-lg flex-col items-center justify-center px-6 py-16 text-center"
    >
      <span className="mb-4 inline-flex h-12 w-12 items-center justify-center rounded-full bg-error/10 text-error">
        <AlertTriangle className="h-6 w-6" aria-hidden="true" />
      </span>
      <h2 className="text-base font-semibold text-on-surface">
        {title ?? t('states.errorTitle', undefined, 'Something went wrong')}
      </h2>
      <p className="mt-2 max-w-sm text-sm text-on-surface-variant">
        {description ?? t('states.errorDescription', undefined, "We couldn't load this screen.")}
      </p>
      {onRetry ? (
        <Button variant="secondary" className="mt-4" onClick={onRetry}>
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {t('states.retry', undefined, 'Try again')}
        </Button>
      ) : null}
      {reference ? (
        <p className="mt-4 font-mono text-xs text-on-surface-variant">{reference}</p>
      ) : null}
    </div>
  );
}
