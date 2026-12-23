'use client';

import { OrgAssignmentPanel } from '@/components/admin/org-assignment-panel';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import type { UserRef } from '@/hooks/use-users';

export default function UserDetailPage() {
  const { id } = useParams<{ id: string }>();
  const tenant = useAuthStore(s => s.tenantId);
  const canRead = useAuthStore(s => s.hasPermission('users:read'));
  const path = '/users/' + encodeURIComponent(id);
  const profile = useQuery({
    queryKey: ['users', 'detail', tenant, id],
    queryFn: () => apiClients.auth.get<UserRef & { createdAt: string }>(path),
    enabled: canRead,
  });
  const access = useQuery({
    queryKey: ['users', 'permissions', tenant, id],
    queryFn: () => apiClients.auth.get<string[]>(path + '/permissions'),
    enabled: canRead,
  });
  const user = profile.data;
  if (!canRead) return <p role="alert">User directory access is required.</p>;
  if (profile.isLoading) return <p role="status">Loading team member…</p>;
  if (!user || profile.isError) return <p role="alert">This team member is unavailable. <Link href="/settings/users">Back to users</Link></p>;
  return (
    <section className="space-y-4 p-4 text-on-surface">
      <Link className="text-primary underline" href="/settings/users">Back to user management</Link>
      <h1 className="text-2xl font-semibold">{[user.firstName,user.lastName].filter(Boolean).join(' ') || user.email}</h1>
      <dl className="grid grid-cols-[auto_1fr] gap-3 break-words">
        <dt>Email</dt><dd>{user.email}</dd>
        <dt>Phone</dt><dd>{user.phone || '—'}</dd>
        <dt>Status</dt><dd>{user.isActive ? 'Active' : 'Inactive'}</dd>
        <dt>Joined</dt><dd>{new Date(user.createdAt).toLocaleDateString()}</dd>
        <dt>Last sign-in</dt><dd>{user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : '—'}</dd>
        <dt>Roles</dt><dd>{user.userRoles?.map(row => row.role.name).join(', ') || 'No roles'}</dd>
      </dl>
      <OrgAssignmentPanel userId={id} />
      <h2 className="font-semibold">Effective permissions</h2>
      {access.isError ? <p role="alert">Permissions unavailable</p> : access.isLoading ? <p>Loading permissions…</p> :
        <ul className="grid gap-2 sm:grid-cols-2">{access.data?.map(key =>
          <li key={key}>{key === '*' ? 'Full access' : key.replaceAll(':', ' · ')}</li>)}</ul>}
    </section>
  );
}
