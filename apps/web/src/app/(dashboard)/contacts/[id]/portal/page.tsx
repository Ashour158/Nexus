'use client';

import { useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useContact } from '@/hooks/use-contacts';

import { useAuthStore } from '@/stores/auth.store';

export default function ContactPortalPage() {
  const params = useParams();
  const router = useRouter();
  const contactId = params.id as string;
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canRead = hasPermission('contacts:read');
  const contactQuery = useContact(contactId);


  const contact = contactQuery.data;
  const accountId = contact?.accountId;
  const path = '/api/v1/portal/users';
  const users = useQuery({
    queryKey: [path, accountId],
    enabled: Boolean(accountId && canRead && hasPermission('settings:read')),
    queryFn: () => apiClients.portal.get<Array<{ id: string; contactId: string; status: string; email: string }>>(
      path, { params: { accountId } }
    ),
  });
  const user = users.data?.find((row) => row.contactId === contactId && row.status !== 'DISABLED');
  const [link, setLink] = useState('');
  const save = useMutation({
    mutationFn: async (action: 'invite' | 'disable') => {
      setLink('');
      if (user && action === 'disable') { await apiClients.portal.delete(path + '/' + user.id); return; }
      const invited = await apiClients.portal.post<{ inviteToken: string }>(path + '/invite', {
        contactId, accountId, email: contact?.email,
        name: [contact?.firstName, contact?.lastName].filter(Boolean).join(' '),
      });
      setLink(window.location.origin + '/customer#invite=' + invited.inviteToken);
    },
    gcTime: 0,
    onSuccess: async () => { await users.refetch(); save.reset(); },
  });

  if (!canRead) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
        <div className="rounded-lg border border-warning/30 bg-warning-container p-6 text-sm text-on-warning-container">
          You do not have permission to view contacts.
        </div>
      </div>
    );
  }

  if (contactQuery.isLoading) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-4 h-64" />
      </div>
    );
  }

  if (contactQuery.isError || !contact) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
        <div className="rounded-lg border border-error/30 bg-error-container p-6 text-sm text-error">
          Failed to load contact.
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-on-surface">
            Portal Access
          </h1>
          <p className="mt-1 text-sm text-on-surface-variant">
            {contact.firstName} {contact.lastName} · {contact.email ?? 'No email'}
          </p>
        </div>
        <Button variant="secondary" onClick={() => router.push(`/contacts/${contactId}`)}>
          ← Back
        </Button>
      </div>

      <section className="space-y-4 rounded-xl border border-outline-variant bg-surface p-6">
        <h2 className="font-semibold">Customer Portal</h2>
        {!hasPermission('settings:read') ? <p>Settings permission required.</p>
          : !accountId ? <p>Link this contact to an account first.</p>
          : users.isError ? <button onClick={() => users.refetch()}>Unable to read access. Retry</button>
          : users.isPending ? <p>Checking access…</p>
          : <>
            <p role="status">Portal login: {user ? user.status + ' · ' + user.email : 'Not enabled'}</p>
            {hasPermission('settings:update') && (user ? (
              <Button disabled={save.isPending} onClick={() => {
                if (window.confirm('Disable portal login for ' + user.email + '?')) save.mutate('disable');
              }}>Disable portal login</Button>
            ) : !contact.email ? <p>Add an email address first.</p> : (
              <Button disabled={save.isPending} onClick={() => save.mutate('invite')}>Create invitation</Button>
            ))}
            {user?.status === 'INVITED' && hasPermission('settings:update') && <Button variant="secondary" disabled={save.isPending} onClick={() => save.mutate('invite')}>Replace invitation</Button>}
            {link && <label className="block">Share this single-use link securely with {contact.email}. It expires in 14 days. No email was sent.
              <input className="w-full rounded border p-2" readOnly value={link} onFocus={e => e.currentTarget.select()} />
            </label>}
            {save.isError && <p role="alert">Could not update access. Check the email and account, then retry.</p>}
          </>}
      </section>
    </div>
  );
}
