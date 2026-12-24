'use client';

import { useState } from 'react';
import { AlertTriangle, KeyRound, Loader2, Plus, RotateCw, Trash2, X } from 'lucide-react';
import { useConfirm } from '@/hooks/use-confirm';
import { formatDate } from '@/lib/format';
import {
  tokenStatus,
  useApiTokens,
  useCreateApiToken,
  useRevokeApiToken,
  useRotateApiToken,
  type ApiToken,
  type CreatedApiToken,
} from '@/hooks/use-api-keys';
import { ApiKeySecretPanel } from './components/api-key-secret-panel';
import { ApiKeyScopePicker } from './components/api-key-scope-picker';
import { ApiKeyRotateDialog } from './components/api-key-rotate-dialog';

/**
 * API keys for the public API.
 *
 * These tokens are the credentials that open /api/v1/ext. The screen creates
 * them, shows the secret once, rotates it with a grace window and revokes it,
 * and shows when each was last used so an admin can retire the ones nothing
 * calls.
 */

const inputClass =
  'w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface placeholder-on-surface-variant/60 focus:border-primary focus:outline-none';

const EXPIRY_CHOICES = [
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 365, label: '1 year' },
];

const STATUS_TONE: Record<string, string> = {
  active: 'bg-success/15 text-success',
  rotated: 'bg-warning/15 text-warning',
  revoked: 'bg-error/15 text-error',
  expired: 'bg-surface-container-highest text-outline',
};

export default function ApiKeysAdminPage() {
  const { confirm, ConfirmDialog } = useConfirm();
  const { tokens, state, message, reload } = useApiTokens();
  const createToken = useCreateApiToken();
  const rotateToken = useRotateApiToken();
  const revokeToken = useRevokeApiToken();

  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>([]);
  const [expiresInDays, setExpiresInDays] = useState<number | undefined>(90);
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const [createdNote, setCreatedNote] = useState<string | undefined>(undefined);
  const [rotating, setRotating] = useState<ApiToken | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleScope(scope: string) {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  }

  function resetForm() {
    setShowForm(false);
    setName('');
    setScopes([]);
    setExpiresInDays(90);
    setError(null);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || scopes.length === 0) return;
    setBusy(true);
    setError(null);
    const result = await createToken({ name: name.trim(), scopes, expiresInDays });
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setCreated(result.data);
    setCreatedNote(undefined);
    resetForm();
    void reload();
  }

  async function handleRotate(graceSeconds: number) {
    if (!rotating) return;
    setBusy(true);
    const result = await rotateToken(rotating.id, graceSeconds);
    setBusy(false);
    setRotating(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setCreated(result.data);
    setCreatedNote(
      graceSeconds === 0
        ? 'The previous secret stopped working immediately.'
        : 'The previous secret keeps working until the grace window ends.'
    );
    void reload();
  }

  async function handleRevoke(token: ApiToken) {
    const ok = await confirm({
      title: 'Revoke API token',
      message: `Revoke “${token.name}” (${token.tokenPrefix}…)? Any integration using it loses access immediately.`,
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (!ok) return;
    const result = await revokeToken(token.id);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    void reload();
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.24em] text-primary">
            <KeyRound className="h-4 w-4" /> Programmatic access
          </p>
          <h1 className="mt-1 text-2xl font-semibold text-on-surface">API Keys</h1>
          <p className="mt-1 text-sm text-on-surface-variant">
            Web API base path <code>/bff/integration/ext/v1</code>. Use a scoped bearer token. The secret is shown once, at creation or rotation.
          </p>
        </div>
        {state === 'forbidden' ? null : (
          <button
            type="button"
            onClick={() => setShowForm(true)}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-surface transition hover:bg-primary"
          >
            <Plus className="h-4 w-4" /> New token
          </button>
        )}
      </header>

      {error ? (
        <div className="flex items-start gap-2 rounded-2xl border border-error/40 bg-error/10 p-4 text-sm text-error">
          <AlertTriangle className="mt-0.5 h-4 w-4" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss">
            <X className="h-4 w-4" />
          </button>
        </div>
      ) : null}

      {created ? (
        <ApiKeySecretPanel
          title={'Token “' + created.record.name + '” ready'}
          token={created.token}
          note={createdNote}
          onDismiss={() => {
            setCreated(null);
            setCreatedNote(undefined);
          }}
        />
      ) : null}

      <div className="overflow-hidden rounded-2xl border border-outline-variant bg-surface">
        {state === 'loading' ? (
          <div className="flex items-center justify-center gap-2 p-12 text-sm text-on-surface-variant">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading tokens…
          </div>
        ) : state === 'forbidden' ? (
          <div className="p-12 text-center" role="alert">
            <AlertTriangle className="mx-auto h-8 w-8 text-error" />
            <p className="mt-3 text-sm font-medium text-on-surface">You cannot manage API tokens</p>
            <p className="mt-1 text-sm text-on-surface-variant">
              {message ?? 'Your account is missing the integrations:manage permission.'} Ask an
              administrator to grant it, or to create the token for you.
            </p>
          </div>
        ) : state === 'error' ? (
          <div className="flex items-center justify-center gap-2 p-12 text-sm text-error">
            <AlertTriangle className="h-4 w-4" /> {message ?? 'Could not load API tokens.'}
          </div>
        ) : tokens.length === 0 ? (
          <div className="p-12 text-center">
            <KeyRound className="mx-auto h-8 w-8 text-on-surface-variant" />
            <p className="mt-3 text-sm text-on-surface-variant">No API tokens yet.</p>
            <button
              type="button"
              onClick={() => setShowForm(true)}
              className="mt-4 inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-surface hover:bg-primary"
            >
              <Plus className="h-4 w-4" /> Create your first token
            </button>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-surface/50 text-left text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Prefix</th>
                <th className="px-4 py-3">Scopes</th>
                <th className="px-4 py-3">Last used</th>
                <th className="px-4 py-3">Expires</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {tokens.map((token) => {
                const status = tokenStatus(token);
                return (
                  <tr key={token.id} className="hover:bg-surface/40">
                    <td className="px-4 py-3 font-medium text-on-surface">{token.name}</td>
                    <td className="px-4 py-3 font-mono text-xs text-on-surface-variant">
                      {token.tokenPrefix}…
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {token.scopes.length === 0 ? (
                          <span className="text-xs text-on-surface-variant">—</span>
                        ) : (
                          token.scopes.map((scope) => (
                            <span
                              key={scope}
                              className="rounded-full bg-surface-container-highest px-2 py-0.5 font-mono text-[11px] text-outline"
                            >
                              {scope}
                            </span>
                          ))
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-on-surface-variant">
                      {token.lastUsedAt ? formatDate(token.lastUsedAt) : 'Never'}
                    </td>
                    <td className="px-4 py-3 text-on-surface-variant">
                      {token.expiresAt ? formatDate(token.expiresAt) : 'Never'}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={
                          'rounded-full px-2 py-0.5 text-[11px] font-medium ' +
                          (STATUS_TONE[status] ?? STATUS_TONE.expired)
                        }
                      >
                        {status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setRotating(token)}
                          disabled={status === 'revoked'}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant px-2.5 py-1.5 text-xs font-medium text-outline hover:bg-surface-container-highest disabled:opacity-40"
                        >
                          <RotateCw className="h-3.5 w-3.5" /> Rotate
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRevoke(token)}
                          disabled={status === 'revoked'}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant px-2.5 py-1.5 text-xs font-medium text-outline hover:bg-error/10 hover:text-error disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Revoke
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {showForm ? (
        <div className="fixed inset-0 z-50 flex justify-end bg-on-surface/50" onClick={resetForm}>
          <form
            onSubmit={submit}
            onClick={(event) => event.stopPropagation()}
            className="flex h-full w-full max-w-md flex-col overflow-y-auto border-l border-outline-variant bg-surface shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-outline-variant px-6 py-4">
              <h2 className="text-lg font-semibold text-on-surface">New API token</h2>
              <button
                type="button"
                onClick={resetForm}
                aria-label="Close"
                className="rounded-lg p-1.5 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-5 px-6 py-5">
              <div>
                <label className="mb-1 block text-xs font-medium uppercase tracking-wide text-on-surface-variant">
                  Name
                </label>
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="ERP nightly sync"
                  className={inputClass}
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium uppercase tracking-wide text-on-surface-variant">
                  Scopes (select at least one)
                </label>
                <ApiKeyScopePicker selected={scopes} onToggle={toggleScope} />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium uppercase tracking-wide text-on-surface-variant">
                  Expires
                </label>
                <select
                  value={expiresInDays ?? 0}
                  onChange={(event) => {
                    const days = Number(event.target.value);
                    setExpiresInDays(days === 0 ? undefined : days);
                  }}
                  className={inputClass}
                >
                  {EXPIRY_CHOICES.map((choice) => (
                    <option key={choice.days} value={choice.days}>
                      {choice.label}
                    </option>
                  ))}
                  <option value={0}>Never (discouraged)</option>
                </select>
              </div>
            </div>

            <div className="flex justify-end gap-2 border-t border-outline-variant px-6 py-4">
              <button
                type="button"
                onClick={resetForm}
                className="rounded-lg border border-outline-variant px-3 py-2 text-sm text-on-surface-variant hover:bg-surface-container-highest"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || !name.trim() || scopes.length === 0}
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-surface disabled:opacity-60"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                Create token
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {rotating ? (
        <ApiKeyRotateDialog
          token={rotating}
          busy={busy}
          onCancel={() => setRotating(null)}
          onConfirm={handleRotate}
        />
      ) : null}

      {ConfirmDialog}
    </div>
  );
}
