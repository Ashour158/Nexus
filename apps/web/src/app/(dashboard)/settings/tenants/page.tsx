'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';

type Workspace = { kind?: 'business_line'|'company'; id: string; name: string; slug: string; isActive: boolean; createdAt: string };

export default function WorkspacePage() {
  const id = useParams<{ id?: string }>()?.id;
  const token = useAuthStore(s => s.accessToken);
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  return <Overview key={JSON.stringify([id, tenant, user])} id={id} token={token} />;
}

function Overview({ id, token }: { id?: string; token?: string | null }) {
  const [workspace, setWorkspace] = useState<Workspace>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setWorkspace(undefined);
    setError('');
    void fetch('/api/admin/tenants' + (id ? '/' + encodeURIComponent(id) : ''), {
      cache: 'no-store', signal,
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    }).then(async response => {
      if (!response.ok) {
        if (!signal.aborted) setError(response.status === 403 ? 'Workspace administrator access is required.'
          : response.status === 404 ? 'Workspace not found.' : 'Could not load this workspace.');
        return;
      }
      const { data } = await response.json();
      const row = id ? data : data[0];
      if (!row?.id) throw new Error();
      if (!signal.aborted) setWorkspace(row);
    }).catch(() => { if (!signal.aborted) setError('Could not load this workspace.'); });
    return () => controller.abort();
  }, [attempt, id, token]);

  return (
    <section className="max-w-3xl space-y-5">
      <h1 className="text-2xl font-semibold text-on-surface">Current workspace</h1>
      {error ? <p role="alert">{error} <button type="button" className="underline" onClick={() => retry(n => n + 1)}>Retry</button></p>
        : !workspace ? <p role="status">Loading workspace…</p> : (
          <>
            <h2 className="text-xl font-semibold">{workspace.name}</h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-8 gap-y-3 border-y border-outline-variant py-4">
              <dt>Workspace type</dt><dd>{workspace.kind==='business_line'?'Separate business line':workspace.kind==='company'?'Independent company':'Existing workspace'}</dd>
              <dt>Slug</dt><dd>{workspace.slug}</dd>
              <dt>Status</dt><dd>{workspace.isActive ? 'Active' : 'Inactive'}</dd>
              <dt>Created</dt><dd>{new Date(workspace.createdAt).toLocaleDateString()}</dd>
            </dl>
            <nav aria-label="Workspace settings" className="flex flex-wrap gap-5 text-primary underline">
              <Link href="/settings/company">Company settings</Link>
              <Link href="/settings/users">Manage users</Link>
              <Link href="/settings/roles">Manage roles</Link>
              <Link href="/settings/org-structure">Departments and levels</Link>
              <Link href="/settings/territories">Territory assignments</Link>
              <Link href="/settings/currencies">Reporting currency</Link>
              <Link href="/register">Create an independent workspace</Link>
            </nav>
          </>
        )}
    </section>
  );
}
