'use client';

import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

export function ProviderAccess({ title, children }: { title:string; children:ReactNode }) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const allowed = useAuthStore(s => s.hasPermission('integrations:read'));
  const availability = useQuery({
    queryKey: ['integration-availability', tenant, user],
    enabled: Boolean(tenant && user && allowed),
    queryFn: async () => {
      const state = await apiClients.integration.get<{externalProvidersEnabled:boolean}>('/integrations/availability');
      if (typeof state?.externalProvidersEnabled !== 'boolean') throw Error('Unknown integration status');
      return state.externalProvidersEnabled;
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  if (tenant && user && allowed && availability.isSuccess && availability.data) {
    return <>{children}</>;
  }
  return <section className="space-y-3 p-6">
    <h1 className="text-xl font-semibold">{title}</h1>
    {!tenant || !user ? <p role="status">Loading workspace…</p>
      : !allowed ? <p role="status">You need integration access to view this page.</p>
      : availability.isError ? <div role="alert">
        Could not check connection availability.{' '}
        <button type="button" className="underline" onClick={() => void availability.refetch()}>Retry</button>
      </div>
      : availability.isPending ? <p role="status">Checking availability…</p>
      : <p role="status">External providers are disabled for this deployment. Connections and sync jobs are paused.</p>}
  </section>;
}
