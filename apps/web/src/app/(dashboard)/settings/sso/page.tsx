'use client';

import { useAuthStore } from '@/stores/auth.store';
import { useEffect, useState } from 'react';

interface SsoConfig {
  provider: string;
  entryPoint: string;
  issuer: string;
  isActive: boolean;
}

export default function SsoPage() {
  const actor = useAuthStore(s => s.tenantId + '/' + s.userId);
  return <SsoSettings key={actor} />;
}

function SsoSettings() {
  const canEdit = useAuthStore(s => s.hasPermission('settings:update'));
  const [config, setConfig] = useState<SsoConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({
    provider: 'azure_ad',
    entryPoint: '',
    issuer: '',
    certificate: '',
  });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const [error, setError] = useState('');
  const fetchConfig = async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/auth/sso/config', { signal, cache: 'no-store' });
      const body = await response.json();
      if (!response.ok || !body.success || (body.data !== null && !body.data?.provider)) throw Error();
      if (!signal?.aborted) {
        setConfig(body.data);
        if (body.data) {
          const { provider, entryPoint, issuer } = body.data;
          setForm({provider, entryPoint, issuer, certificate:''});
        }
      }
    } catch {
      if (!signal?.aborted) setError('Could not load single sign-on settings.');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void fetchConfig(controller.signal);
    return () => controller.abort();
  }, []);

  const submit = async (toggle: boolean) => {
    if (saving || loading) return;
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      const response = await fetch('/api/auth/sso/config' + (toggle ? '/toggle' : ''), {
        method: toggle ? 'PATCH' : 'POST',
        ...(!toggle && {headers:{'Content-Type':'application/json'},body:JSON.stringify(form)}),
      });
      if (!response.ok || !(await response.json()).success) throw Error();
      await fetchConfig();
      setSaved(!toggle);
    } catch {
      setError('Could not update single sign-on. Check the configuration before trying again.');
    } finally {
      setSaving(false);
    }
  };

  const providers = [
    { id: 'azure_ad', label: 'Microsoft Azure AD', emoji: '🔷' },
    { id: 'okta', label: 'Okta', emoji: '🔑' },
    { id: 'google', label: 'Google Workspace', emoji: '🟢' },
    { id: 'saml', label: 'Generic SAML 2.0', emoji: '🔐' },
  ];

  return (
    <div className="max-w-2xl p-6">
      <h1 className="mb-2 text-xl font-semibold text-on-surface ">Single Sign-On (SSO)</h1>
      <p className="mb-6 text-sm text-on-surface-variant dark:text-on-surface-variant">
        Configure SAML 2.0 or Azure AD SSO for enterprise login.
      </p>

      {loading && <p role="status">Checking configuration…</p>}
      {error && <p role="alert">{error} <button type="button" onClick={() => void fetchConfig()}>Reload settings</button></p>}
      {!loading && !error && !config && <p role="status">Single sign-on has not been configured yet.</p>}
      {!loading && config ? (
        <div
          className={`mb-6 flex items-center justify-between rounded-xl border p-4 ${
            config.isActive
              ? 'border-success/30 bg-success-container '
              : 'border-outline-variant bg-surface-container-low dark:border-outline-variant dark:bg-surface-container-high'
          }`}
        >
          <div>
            <p className="font-medium text-on-surface ">
              SSO is {config.isActive ? 'enabled' : 'disabled'}
            </p>
            <p className="text-sm text-on-surface-variant dark:text-on-surface-variant">
              Provider: {config.provider.toUpperCase()}
            </p>
          </div>
          <button
            type="button"
            disabled={saving || loading || !canEdit} onClick={() => void submit(true)}
            className={`rounded-lg px-4 py-2 text-sm font-medium ${
              config.isActive
                ? 'bg-error-container text-error hover:bg-error-container'
                : 'bg-success text-white hover:bg-success'
            }`}
          >
            {config.isActive ? 'Disable SSO' : 'Enable SSO'}
          </button>
        </div>
      ) : null}

      {canEdit && !loading && (config || !error || form.certificate) && <form
        onChange={() => setSaved(false)}
        onSubmit={e => { e.preventDefault(); void submit(false); }}
        className="rounded-xl border border-outline-variant bg-surface p-5 dark:border-outline-variant dark:bg-surface"
      >
        <h2 className="mb-4 font-semibold text-on-surface dark:text-outline">IdP Configuration</h2>

        <div className="mb-4">
          <label className="mb-2 block text-xs text-on-surface-variant">Provider</label>
          <div className="grid grid-cols-2 gap-2">
            {providers.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => { setSaved(false); setForm((f) => ({ ...f, provider: p.id })); }}
                className={`flex items-center gap-2 rounded-lg border p-3 text-sm transition-colors ${
                  form.provider === p.id
                    ? 'border-primary bg-primary-container text-primary '
                    : 'border-outline-variant hover:border-outline-variant dark:border-outline'
                }`}
              >
                <span>{p.emoji}</span>
                <span className="font-medium">{p.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="mb-4 space-y-3">
          <div>
            <label className="mb-1 block text-xs text-on-surface-variant">SSO Entry Point URL *</label>
            <input
              required
              type="url"
              placeholder="https://login.microsoftonline.com/{tenant}/saml2"
              className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm dark:border-outline dark:bg-surface-container-high "
              aria-label="SSO Entry Point URL" value={form.entryPoint}
              onChange={(e) => setForm((f) => ({ ...f, entryPoint: e.target.value }))}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-on-surface-variant">SP Entity ID / Issuer *</label>
            <input
              required
              placeholder="nexus-crm-your-company"
              className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm dark:border-outline dark:bg-surface-container-high "
              aria-label="SP Entity ID / Issuer" value={form.issuer}
              onChange={(e) => setForm((f) => ({ ...f, issuer: e.target.value }))}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-on-surface-variant">IdP Certificate (PEM) *</label>
            <textarea
              required
              rows={5}
              className="w-full resize-none rounded-lg border border-outline-variant px-3 py-2 font-mono text-xs dark:border-outline dark:bg-surface-container-high "
              aria-label="IdP Certificate (PEM)" value={form.certificate}
              onChange={(e) => setForm((f) => ({ ...f, certificate: e.target.value }))}
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={saving || loading || !canEdit}
          className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary disabled:opacity-50"
        >
          {saving ? 'Saving...' : saved && !error ? 'Saved!' : 'Save Configuration'}
        </button>
      </form>}
    </div>
  );
}
