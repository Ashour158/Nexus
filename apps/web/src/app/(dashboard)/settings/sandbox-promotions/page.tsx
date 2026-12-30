'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  GitPullRequest,
  Play,
  RotateCcw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

type EnvironmentRow = {
  id: string;
  name: string;
  kind: 'production' | 'sandbox' | string;
};

type DiffEntry = {
  objectType: string;
  objectKey: string;
  operation: string;
  existsInProduction: boolean;
  changesObject: boolean;
  noop: boolean;
  fields: Array<{ field: string; from: unknown; to: unknown }>;
};

type PromotionRow = {
  id: string;
  sourceEnvironment: string;
  targetEnvironment: string;
  status: 'requested' | 'approved' | 'rejected' | 'applied' | 'reverted' | string;
  diff?: DiffEntry[];
  changeIds?: string[];
  requestedBy: string;
  requestedAt: string;
  approvedBy?: string | null;
  approvedAt?: string | null;
  appliedBy?: string | null;
  appliedAt?: string | null;
  rejectedBy?: string | null;
  rejectionReason?: string | null;
  revertedBy?: string | null;
  revertedAt?: string | null;
};

async function metadataFetch<T>(path: string, token: string | null, init?: RequestInit): Promise<T> {
  const res = await fetch(`/bff/metadata${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.error?.message ?? json.error ?? `Request failed (${res.status})`);
  }
  return json.data as T;
}

export default function SandboxPromotionsPage() {
  const token = useAuthStore((s) => s.accessToken);
  const qc = useQueryClient();
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const canEdit = useAuthStore(s => s.hasPermission('settings:update'));
  const [selected, select] = useState<string[]>([]);
  const [label, setLabel] = useState('');
  const [entity, setEntity] = useState('contact');
  const [kind, setKind] = useState('text');
  const [sourceEnv, setSourceEnv] = useState('sandbox');
  const [rejectId, setRejectId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const envsQuery = useQuery({
    queryKey: ['metadata-environments', tenant, user],
    enabled: Boolean(tenant && user),
    queryFn: () => metadataFetch<EnvironmentRow[]>('/environments', token),
  });

  const promotionsQuery = useQuery({
    queryKey: ['metadata-promotions', tenant, user],
    enabled: Boolean(tenant && user),
    queryFn: () => metadataFetch<PromotionRow[]>('/promotions', token),
  });

  const path = '/environments/' + encodeURIComponent(sourceEnv) + '/changes';
  const staged = useQuery({
    queryKey: ['metadata-staged', tenant, user, sourceEnv], enabled: Boolean(tenant && user),
    queryFn: () => metadataFetch<Array<{id:string; objectKey:string; operation:string; objectType:string; promotionId?:string|null; after?:{name?:string}}>>(path+'?status=pending&available=true',token),
  });
  const available = (staged.data ?? []).filter(row => !row.promotionId);
  const chosen = available.filter(row => selected.includes(row.id)).map(row => row.id);
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['metadata-staged'] });
    qc.invalidateQueries({ queryKey: ['metadata-promotions'] });
    qc.invalidateQueries({ queryKey: ['metadata-environments'] });
  };

  const stage = useMutation({
    mutationFn: () => metadataFetch<{id:string}>(path,token,{
      method:'POST', body:JSON.stringify({objectType:'customField',operation:'create',
        after:{entityType:entity,name:label.trim(),fieldType:kind,apiKey:'field_'+crypto.randomUUID().replaceAll('-','')}}),
    }),
    onSuccess: () => {
      setLabel('');
      notify.success('Field staged. Select the changes to submit for review.');
      invalidate();
    },
    onError: (err) => notify.error('Could not stage field',err.message),
  });

  const requestMutation = useMutation({
    mutationFn: () =>
      metadataFetch<PromotionRow>('/promotions', token, {
        method: 'POST',
        body: JSON.stringify({ source: sourceEnv, changeIds: chosen }),
      }),
    onSuccess: () => {
      select([]);
      notify.success('Promotion requested from ' + sourceEnv);
      invalidate();
    },
    onError: (err) => notify.error('Promotion refused', err.message),
  });

  const approveMutation = useMutation({
    mutationFn: (id: string) =>
      metadataFetch<PromotionRow>(`/promotions/${encodeURIComponent(id)}/approve`, token, {
        method: 'POST',
      }),
    onSuccess: () => {
      notify.success('Promotion approved');
      invalidate();
    },
    onError: (err) => notify.error('Approval failed', err.message),
  });

  const rejectMutation = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      metadataFetch<PromotionRow>(`/promotions/${encodeURIComponent(id)}/reject`, token, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    onSuccess: () => {
      notify.success('Promotion rejected');
      setRejectId(null);
      setRejectReason('');
      invalidate();
    },
    onError: (err) => notify.error('Reject failed', err.message),
  });

  const applyMutation = useMutation({
    mutationFn: (id: string) =>
      metadataFetch<PromotionRow>(`/promotions/${encodeURIComponent(id)}/apply`, token, {
        method: 'POST',
      }),
    onSuccess: () => {
      notify.success('Promotion applied to production');
      invalidate();
    },
    onError: (err) => notify.error('Apply refused', err.message),
  });

  const revertMutation = useMutation({
    mutationFn: (id: string) =>
      metadataFetch<PromotionRow>(`/promotions/${encodeURIComponent(id)}/revert`, token, {
        method: 'POST',
      }),
    onSuccess: () => {
      notify.success('Promotion reverted cleanly');
      invalidate();
    },
    onError: (err) => notify.error('Revert failed', err.message),
  });

  const sandboxEnvs = (envsQuery.data ?? []).filter((e) => e.kind !== 'production');

  return (
    <div className="space-y-6 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <GitPullRequest className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold text-on-surface">Sandbox &amp; Metadata Promotions</h1>
          </div>
          <p className="mt-1 text-sm text-on-surface-variant">
            Stage a field or select pending changes. A second administrator reviews the changes before publication.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="promo-source" className="sr-only">
            Source sandbox environment
          </label>
          <select
            id="promo-source"
            value={sourceEnv}
            onChange={(e) => { setSourceEnv(e.target.value); select([]); }}
            className="rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
          >
            {sandboxEnvs.length > 0 ? (
              sandboxEnvs.map((e) => (
                <option key={e.id} value={e.name}>
                  {e.name}
                </option>
              ))
            ) : (
              <option value="sandbox">sandbox</option>
            )}
          </select>
          <Button
            type="button"
            onClick={() => requestMutation.mutate()}
            disabled={!canEdit || staged.isError || !chosen.length || chosen.length !== selected.length || requestMutation.isPending}
          >
            {requestMutation.isPending ? 'Computing Diff...' : 'Request Promotion'}
          </Button>
        </div>
      </header>
      <section className="rounded-xl border border-outline-variant bg-surface p-5 space-y-4">
        <h2 className="font-semibold">Sandbox changes</h2>
        {canEdit && <form className="flex flex-wrap items-end gap-3" onSubmit={e=>{e.preventDefault();if(label.trim()) stage.mutate();}}>
          <label>Module<select className="block border rounded p-2" value={entity} onChange={e=>setEntity(e.target.value)}>
            {['contact','account','lead','deal'].map(value=><option key={value} value={value}>{value}</option>)}
          </select></label>
          <label>Field label<input className="block border rounded p-2" required maxLength={100} value={label} onChange={e=>setLabel(e.target.value)} /></label>
          <label>Field type<select className="block border rounded p-2" value={kind} onChange={e=>setKind(e.target.value)}>
            {['text','number','date'].map(value=><option key={value} value={value}>{value}</option>)}
          </select></label>
          <Button type="submit" disabled={!label.trim() || stage.isPending}>Stage field</Button>
        </form>}
        {staged.isError ? <p role="alert">Cannot load pending changes. <button onClick={()=>void staged.refetch()}>Retry</button></p>
          : staged.isLoading ? <p>Loading changes…</p> : !available.length ? <p>No changes awaiting selection.</p>
          : <fieldset disabled={!canEdit || requestMutation.isPending}><legend>Choose changes for review ({chosen.length} selected)</legend>
            {available.map(row=><label key={row.id} className="flex gap-2 py-2">
              <input type="checkbox" checked={selected.includes(row.id)} onChange={e=>select(e.target.checked ? [...selected,row.id] : selected.filter(value=>value!==row.id))}/>
              {row.operation} · {row.objectType} · {row.after?.name ?? row.objectKey}
            </label>)}
          </fieldset>}
        <Button type="button" variant="secondary" onClick={invalidate}>Refresh changes</Button>
      </section>

      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold text-on-surface">Promotion Queue &amp; History</h2>
        {promotionsQuery.isError ? (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-error/40 bg-error-container/30 p-3 text-sm text-on-error-container">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            {promotionsQuery.error instanceof Error
              ? promotionsQuery.error.message
              : 'Unable to load promotions'}
          </div>
        ) : promotionsQuery.isLoading ? (
          <p className="text-sm text-on-surface-variant">Loading promotions...</p>
        ) : (promotionsQuery.data ?? []).length === 0 ? (
          <p className="text-sm text-on-surface-variant">
            No metadata promotions recorded yet. Stage changes in a sandbox environment and click Request Promotion.
          </p>
        ) : (
          <div className="space-y-4">
            {(promotionsQuery.data ?? []).map((promo) => (
              <article
                key={promo.id} data-promotion={promo.id}
                className="rounded-lg border border-outline-variant bg-surface-container-lowest p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-on-surface">
                        {promo.sourceEnvironment} → {promo.targetEnvironment}
                      </span>
                      <span className="rounded bg-primary-container px-2 py-0.5 text-xs font-semibold uppercase text-on-primary-container">
                        {promo.status}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-on-surface-variant">
                      Requested by <strong>{promo.requestedBy}</strong> on{' '}
                      {new Date(promo.requestedAt).toLocaleString()}
                      {promo.approvedBy ? ` · Approved by ${promo.approvedBy}` : ''}
                      {promo.appliedBy ? ` · Applied by ${promo.appliedBy}` : ''}
                    </p>
                    {promo.rejectionReason ? (
                      <p className="mt-1 text-xs text-error">
                        Rejected: {promo.rejectionReason}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {promo.status === 'requested' ? (
                      <>
                        <Button
                          type="button"
                          onClick={() => approveMutation.mutate(promo.id)}
                          disabled={!canEdit || promo.requestedBy === user || approveMutation.isPending}
                        >
                          <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                          Approve
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          onClick={() => setRejectId(rejectId === promo.id ? null : promo.id)}
                        >
                          <XCircle className="mr-1.5 h-3.5 w-3.5" />
                          Reject
                        </Button>
                      </>
                    ) : null}
                    {promo.status === 'approved' ? (
                      <Button
                        type="button"
                        onClick={() => applyMutation.mutate(promo.id)}
                        disabled={!canEdit || applyMutation.isPending}
                      >
                        <Play className="mr-1.5 h-3.5 w-3.5" />
                        Apply to Production
                      </Button>
                    ) : null}
                    {promo.status === 'applied' ? (
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => revertMutation.mutate(promo.id)}
                        disabled={!canEdit || revertMutation.isPending}
                      >
                        <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                        Revert
                      </Button>
                    ) : null}
                  </div>
                </div>

                {rejectId === promo.id ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-error/30 bg-error-container/20 p-3">
                    <label htmlFor={`reject-${promo.id}`} className="sr-only">
                      Rejection reason
                    </label>
                    <input
                      id={`reject-${promo.id}`}
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      placeholder="Reason for rejecting this promotion..."
                      className="flex-1 rounded border border-outline-variant bg-surface px-3 py-1.5 text-xs text-on-surface"
                    />
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={!rejectReason.trim() || rejectMutation.isPending}
                      onClick={() => rejectMutation.mutate({ id: promo.id, reason: rejectReason.trim() })}
                    >
                      Confirm Reject
                    </Button>
                  </div>
                ) : null}

                {Array.isArray(promo.diff) && promo.diff.length > 0 ? (
                  <div className="mt-3 overflow-x-auto rounded border border-outline-variant/70">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-surface-container-low text-[11px] uppercase text-on-surface-variant">
                        <tr>
                          <th className="px-3 py-1.5">Object</th>
                          <th className="px-3 py-1.5">Natural Key</th>
                          <th className="px-3 py-1.5">Op</th>
                          <th className="px-3 py-1.5">Changed Fields</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-outline-variant/50">
                        {promo.diff.map((entry) => (
                          <tr key={`${entry.objectType}-${entry.objectKey}`}>
                            <td className="px-3 py-1.5 font-mono font-medium">{entry.objectType}</td>
                            <td className="px-3 py-1.5 font-mono">{entry.objectKey}</td>
                            <td className="px-3 py-1.5 uppercase">{entry.operation}</td>
                            <td className="px-3 py-1.5">
                              {entry.fields.length === 0
                                ? '—'
                                : entry.fields.map(f => <div key={f.field} className="break-words">
                                    <strong>{f.field}</strong> · {String(f.from ?? '—')} → {String(f.to ?? '—')}
                                  </div>)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
