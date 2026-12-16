'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

interface Branding {
  primaryColor: string;
  companyName: string | null;
  logoUrl: string | null;
}

const path = '/api/v1/portal/branding';

export default function PortalSettingsPage() {
  const can = useAuthStore((s) => s.hasPermission);
  const cache = useQueryClient();
  const branding = useQuery({
    queryKey: [path],
    queryFn: () => apiClients.portal.get<Branding | null>(path),
    enabled: can('settings:read'),
  });
  const save = useMutation({
    mutationFn: (body: Branding) => apiClients.portal.patch<Branding>(path, body),
    onSuccess: (data) => { cache.setQueryData([path], data); },
  });
  if (!can('settings:read')) return <p>Settings permission required.</p>;
  if (branding.isError) return <button onClick={() => branding.refetch()}>Could not load branding. Retry</button>;
  if (branding.isPending) return <p>Loading portal settings…</p>;
  const current = branding.data;
  return (
    <form className="mx-auto max-w-2xl space-y-6 p-6" onChange={() => save.reset()}
      onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const read = (name: string) => String(fields.get(name) ?? '').trim();
        save.mutate({ primaryColor: read('color'), companyName: read('company') || null, logoUrl: read('logo') || null });
      }}>
      <h1 className="text-2xl font-bold">Portal Settings</h1>
      <fieldset disabled={!can('settings:update') || save.isPending}
        className="space-y-4 rounded-xl border border-outline-variant bg-surface p-6">
        <legend>Branding</legend>
        <label className="block">Primary color
          <input className="ml-3" name="color" type="color" defaultValue={current?.primaryColor ?? '#3B82F6'} />
        </label>
        <label className="block">Company name
          <input name="company" className="block w-full rounded border p-2" defaultValue={current?.companyName ?? ''} />
        </label>
        <label className="block">Logo URL
          <input type="url" name="logo" pattern="https://.+" placeholder="https://example.com/logo.png"
            className="block w-full rounded border p-2" defaultValue={current?.logoUrl ?? ''} />
        </label>
        <button className="rounded-lg bg-primary px-4 py-2 text-on-primary disabled:opacity-50">
          {save.isPending ? 'Saving…' : 'Save settings'}
        </button>
      </fieldset>
      {save.isSuccess && <p role="status">Portal settings saved.</p>}
      {save.isError && <p role="alert">Unable to save portal settings. Please retry.</p>}
    </form>
  );
}
