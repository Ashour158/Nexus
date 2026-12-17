'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { useOnboarding } from '@/hooks/use-onboarding';

type Job = {
  source: string; record: string; label: string; status: string; date: string;
  owner?: string; evidence: string; href: string; retry: boolean;
  events: { userId: string; action: string; createdAt: string }[];
};

const done = new Set(['SYNCED','SENT','SUPPRESSED','COMPLETED','DELIVERED','EXPIRED']);
export default function Operations() {
  const token = useAuthStore(s => s.accessToken);
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const [all, setAll] = useState(false);
  const [search, setSearch] = useState('');
  const { data: activation } = useOnboarding();
  async function read(body?: object) {
    const response = await fetch('/api/operations', {
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load operations');
    return result;
  }
  const work = useQuery<{ rows: Job[]; unavailable: string[] }>({
    queryKey: ['operations', tenant, user], queryFn: () => read(), refetchInterval: 60000, retry: false,
  });
  const change = useMutation({ mutationFn: (body: object) => read(body), onSettled: () => void work.refetch() });
  const rows = work.data?.rows.filter(row => (all || !done.has(row.status)) &&
    [row.source,row.record,row.label,row.owner,row.status].join(' ').toLowerCase().includes(search.trim().toLowerCase())) ?? [];
  return <main className="space-y-5 p-5 text-sm text-on-surface">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold">Operations</h1>
        <p className="text-on-surface-variant">Review the latest 100 records per service. Oldest first.</p></div>
      <button className="rounded-md border px-3 py-2" onClick={() => void work.refetch()}>Refresh</button>
    </header>
    <div className="flex flex-wrap items-center gap-4">
      <input className="min-w-60 rounded-md border bg-surface px-3 py-2" aria-label="Search operations" placeholder="Search records, owners or status" value={search} onChange={e => setSearch(e.target.value)} />
      <label><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} /> Include completed</label>
    </div>
    {work.isLoading && <p>Checking services…</p>}
    {!!work.data?.unavailable.length && <p role="alert">Unavailable services — {work.data.unavailable.join(', ')}. Their records are missing from this list.</p>}
    {(work.error || change.error) && <p role="alert">{(work.error ?? change.error)?.message}</p>}
    <div className="overflow-x-auto rounded-lg border bg-surface">
      <table className="w-full text-left"><thead className="bg-surface-container"><tr>
        {['Record','Status','Owner','Age','Evidence','Next action'].map(label => <th className="p-3" key={label}>{label}</th>)}
      </tr></thead>
      <tbody>{rows.map(row => {
        const action = (action: string) => change.mutate({ action, source: row.source, record: row.record });
        const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(row.date)) / 60000));
        return <tr key={row.source + row.record} className="border-t">
          <td className="p-3"><Link href={row.href} className="font-medium text-primary hover:underline">{row.label}</Link>
            <div className="max-w-52 truncate text-xs" title={row.record}>{row.record}</div></td>
          <td className="p-3">{row.status}</td>
          <td className="p-3">{row.owner || 'Unassigned'}{!done.has(row.status) && user !== row.owner &&
            <button className="block text-primary" disabled={change.isPending} onClick={() => action('CLAIM')}>Assign to me</button>}</td>
          <td className="p-3" title={row.date}>{minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + ' h'}</td>
          <td className="p-3">{row.evidence}
            {!!row.events.length && <details><summary>History</summary>{row.events.map((e,i) => <p key={i}>{e.userId} · {e.action} · {new Date(e.createdAt).toLocaleString()}</p>)}</details>}</td>
          <td className="p-3">{row.retry
            ? <button disabled={change.isPending} onClick={() => action('RETRY_REQUESTED')} className="rounded bg-primary px-3 py-1 text-white">Retry</button>
            : <Link className="text-primary" href={row.href}>{done.has(row.status) ? 'View' : 'Review'}</Link>}</td>
        </tr>;
      })}</tbody></table>
      {work.data && !rows.length && <p className="p-5">No matching records in the available services.</p>}
    </div>
    {!!activation?.cohorts?.length && <section><h2 className="font-semibold">First completed follow-up by role</h2>
      {activation.cohorts.map(group => <p key={group.month + group.role}>{group.month} · {group.role} · {group.activated} of {group.started} users</p>)}
    </section>}
  </main>;
}
