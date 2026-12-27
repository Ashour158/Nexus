'use client';

import type { useUpdateAccount } from '@/hooks/use-accounts';

export function AccountSaveFeedback({ update, onConfirmed }: {
  update: ReturnType<typeof useUpdateAccount>;
  onConfirmed?: () => void;
}) {
  if (update.isPending) return <p role="status">Checking account changes…</p>;
  if (update.isError) {
    const edit = update.variables;
    return (
      <div role="alert" className="rounded-lg border border-error/30 bg-error-container p-3 text-sm text-error">
        {update.error.message}
        {update.uncertain && edit && (
          <div className="mt-2 flex flex-wrap gap-4">
            <button type="button" className="font-bold underline"
              onClick={() => update.mutate({ ...edit, checkOnly: true }, { onSuccess: onConfirmed })}>
              Check saved values
            </button>
            <button type="button" className="underline" onClick={() => window.location.reload()}>
              Discard draft and reload
            </button>
          </div>
        )}
      </div>
    );
  }
  if (!update.data) return null;
  return (
    <p role="status" className="rounded-lg bg-surface-container p-3 text-sm">
      {update.data === 'review' ? 'Submitted for approval. The account has not changed yet.'
        : update.data === 'confirmed' ? 'Checked the account. Your changes are present.'
        : 'Account saved.'}
    </p>
  );
}
