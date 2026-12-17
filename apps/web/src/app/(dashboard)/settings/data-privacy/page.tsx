'use client';

import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';

type Job = {
  id: string; kind: 'TRANSFER' | 'EXPORT'; status: string; summary: string;
  requestedBy: string; createdAt: string; attempts: number; expiresAt?: string;
};
type Member = { id: string; firstName: string; lastName: string; isActive: boolean };
const choices = ['accounts', 'contacts', 'leads', 'deals', 'activities'];
const field = 'w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm';
const action = 'rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary disabled:opacity-50';
const card = 'space-y-3 rounded-xl border border-outline-variant bg-surface p-5';

export default function DataPrivacyPage() {
  const token = useAuthStore(s => s.accessToken);
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const allowed = useAuthStore(s => s.isAdmin());
  const [fromUserId, from] = useState('');
  const [toUserId, to] = useState('');
  const [modules, select] = useState(choices);
  const [subject, setSubject] = useState('');
  const [gdprEmail, eraseEmail] = useState('');
  const [reason, setReason] = useState('');
  const [confirmed, confirm] = useState(false);
  const enabled = Boolean(tenant && user && allowed);

  async function api<T,>(path: string, body?: unknown): Promise<T> {
    const response = await fetch('/api/auth/' + path, {
      method: body ? 'POST' : 'GET', cache: 'no-store',
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const value = await response.json();
    if (!response.ok || value.success === false) throw new Error(
      typeof value.error === 'string' ? value.error : value.error?.message ?? 'Request failed. Check the job list before retrying.'
    );
    return value.data ?? value;
  }

  const team = useQuery({
    queryKey: ['ownership-users', tenant, user], enabled,
    queryFn: () => api<Member[]>('data-ownership/users'),
  });
  const jobs = useQuery({
    queryKey: ['ownership-jobs', tenant, user], enabled,
    queryFn: () => api<Job[]>('data-ownership/jobs'), refetchInterval: 15000,
  });
  const submit = useMutation({
    mutationFn: ({ path, body }: { path: string; body: object }) => api<Job>(path, body),
    onSuccess: job => {
      if (job.status === 'FAILED') notify.error('Job needs attention', job.summary);
      else notify.success(job.summary);
      if (job.kind === 'EXPORT') setSubject('');
    },
    onError: (error: Error) => notify.error('Could not confirm completion', error.message),
    onSettled: () => jobs.refetch(),
  });
  const erase = useMutation({
    mutationFn: () => api<{ requestId: string }>('gdpr/erasure', { subjectEmail: gdprEmail, reason }),
    onSuccess: row => { notify.success('Erasure requested · ' + row.requestId); confirm(false); },
    onError: (error: Error) => notify.error('Request failed', error.message),
  });

  async function download(job: Job) {
    try {
      const report = await api<unknown>('data-ownership/jobs/' + job.id + '/result');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
      link.download = 'crm-profiles-' + job.id + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    } catch {
      notify.error('Download unavailable', 'Check the expiry or request a new export.');
    }
  }

  if (!allowed) return <p className="p-8">Administrator access required.</p>;
  return <main className="mx-auto max-w-4xl space-y-5 px-4 py-6 text-on-surface">
    <h1 className="text-2xl font-bold">Data ownership &amp; privacy</h1>
    <div className="grid gap-4 lg:grid-cols-2">
      <section className={card}>
        <h2 className="font-semibold">Transfer CRM ownership</h2>
        <p className="text-sm text-on-surface-variant">Note authors and historical activity creators stay unchanged.</p>
        <select className={field} aria-label="Current owner" value={fromUserId} onChange={e => from(e.target.value)}>
          <option value="">Current owner</option>
          {team.data?.map(m => <option key={m.id} value={m.id}>{m.firstName} {m.lastName}{!m.isActive && ' (inactive)'}</option>)}
        </select>
        <select className={field} aria-label="New owner" value={toUserId} onChange={e => to(e.target.value)}>
          <option value="">New owner</option>
          {team.data?.filter(m => m.isActive && m.id !== fromUserId).map(m => <option key={m.id} value={m.id}>{m.firstName} {m.lastName}</option>)}
        </select>
        {team.isError && <p role="alert">Team members unavailable.</p>}
        <div className="flex flex-wrap gap-3">{choices.map(item =>
          <label key={item} className="text-sm capitalize"><input type="checkbox" checked={modules.includes(item)}
            onChange={e => select(e.target.checked ? [...modules, item] : modules.filter(m => m !== item))} /> {item}</label>
        )}</div>
        <button className={action} disabled={!fromUserId || !toUserId || toUserId === fromUserId || !modules.length || submit.isPending}
          onClick={() => submit.mutate({ path: 'data-ownership/transfer', body: { fromUserId, toUserId, modules } })}>Transfer selected records</button>
      </section>
      <section className={card}>
        <h2 className="font-semibold">Export CRM profiles</h2>
        <p className="text-sm text-on-surface-variant">Download matching contact and lead IDs, names, email and phone. Other services, notes and communications are outside this export.</p>
        <input className={field} aria-label="Email or CRM profile ID" value={subject} onChange={e => setSubject(e.target.value)} placeholder="Email or CRM profile ID" />
        <button className={action} disabled={!subject.trim() || submit.isPending}
          onClick={() => submit.mutate({ path: 'gdpr/export', body: subject.includes('@') ? { subjectEmail: subject } : { subjectId: subject } })}>Prepare JSON export</button>
      </section>
    </div>
    <section className={card}>
      <h2 className="font-semibold">Recent jobs</h2>
      {jobs.isError ? <p role="alert">Job history unavailable.</p> : jobs.isLoading ? <p>Loading…</p> : !jobs.data?.length ? <p>No jobs yet.</p> : jobs.data.map(job =>
        <article key={job.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-outline-variant pt-3 text-sm">
          <div>
            <strong>{job.kind} · {job.status}</strong>
            <p>{job.summary}</p>
            <p className="text-xs text-on-surface-variant">{new Date(job.createdAt).toLocaleString()} · {job.requestedBy} · Attempt {job.attempts}</p>
            {job.expiresAt && <p className="text-xs">Download expiry {new Date(job.expiresAt).toLocaleString()}</p>}
          </div>
          {job.status === 'FAILED' && <button className={action} disabled={submit.isPending}
            onClick={() => submit.mutate({ path: 'data-ownership/jobs/' + job.id + '/retry', body: {} })}>Retry job</button>}
          {job.kind === 'EXPORT' && job.status === 'COMPLETED' && <button className={action} onClick={() => download(job)}>Download JSON</button>}
        </article>)}
    </section>
    <section className={card}>
      <h2 className="font-semibold">Request erasure</h2>
      <input className={field} type="email" value={gdprEmail} onChange={e => eraseEmail(e.target.value)} placeholder="person@example.com" aria-label="Erasure subject email" />
      <textarea className={field} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason" aria-label="Reason" />
      <label className="block text-sm"><input type="checkbox" checked={confirmed} onChange={e => confirm(e.target.checked)} /> I confirm this erasure is required and irreversible.</label>
      <button className="rounded-lg bg-error px-4 py-2 text-sm text-white disabled:opacity-50" onClick={() => erase.mutate()}
        disabled={!gdprEmail || !confirmed || erase.isPending}>Submit erasure request</button>
    </section>
  </main>;
}
