'use client';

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
  const save = useMutation({
    mutationFn: async (password: string) => {
      if (user) return apiClients.portal.delete(path + '/' + user.id);
      return apiClients.portal.post(path, {
        contactId, accountId, email: contact?.email, password,
        name: [contact?.firstName, contact?.lastName].filter(Boolean).join(' '),
      });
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
                if (window.confirm('Disable portal login for ' + user.email + '?')) save.mutate('');
              }}>Disable portal login</Button>
            ) : !contact.email ? <p>Add an email address first.</p> : (
              <form className="space-y-3" onSubmit={(e) => {
                e.preventDefault();
                save.mutate(String(new FormData(e.currentTarget).get('password')));
              }}>
                <p>Set a new password and share it securely with the contact. No email will be sent.</p>
                <label>Portal password
                  <input name="password" autoComplete="new-password" className="ml-3 rounded border p-2"
                    type="password" required minLength={8} />
                </label>
                <Button type="submit" disabled={save.isPending}>Enable portal login</Button>
              </form>
            ))}
            {save.isError && <p role="alert">Could not update access. Check the email and account, then retry.</p>}
          </>}
      </section>
    </div>
  );
}
