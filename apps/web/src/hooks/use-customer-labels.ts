'use client';

import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { recordUnavailable } from '@/lib/finance-read';
import { lookup } from '@/lib/lookup';
import { useAuthStore } from '@/stores/auth.store';

type Collection = 'accounts' | 'contacts';
type Label = { id: string; name: string };

export function useCustomerLabels(collection: Collection, requested: Array<string | undefined | null>) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const roles = useAuthStore(s => s.roles);
  const grants = useAuthStore(s => s.permissions);
  const allowed = useAuthStore(s => s.hasPermission(collection + ':read'));
  const ids = [...new Set(requested.filter((id): id is string =>
    !!id && /^[a-zA-Z0-9_-]{1,128}$/.test(id)))].sort();
  const enabled = Boolean(tenant && user && allowed && ids.length);
  const query = useQuery({
    queryKey: [collection, 'list', 'customer-labels', tenant, user, roles, grants, ids],
    enabled,
    gcTime: 0,
    refetchOnMount: 'always',
    retry: false,
    queryFn: async ({ signal }) => {
      const client = apiClients[collection];
      const labels = new Map<string, string>();
      if (process.env.NODE_ENV === 'development') {
        // The local preview stores individual records and has no batch endpoint.
        const names = await lookup(ids, async id => {
          const row = await client.get<{ name?: string; firstName?: string; lastName?: string }>(
            '/' + collection + '/' + id, { signal, quietAccessDenied: true });
          return collection === 'accounts' ? row.name : [row.firstName, row.lastName].filter(Boolean).join(' ');
        }, signal);
        for (const [id, name] of Object.entries(names)) if (name) labels.set(id, name);
        return labels;
      }
      for (let start = 0; start < ids.length; start += 30) {
        const batch = ids.slice(start, start + 30);
        const rows = await client.get<Label[]>('/' + collection + '/reference-labels', {
          params: { ids: batch.join(',') }, signal, quietAccessDenied: true,
        });
        for (const row of rows) {
          if (batch.includes(row.id) && row.name?.trim()) labels.set(row.id, row.name.trim());
        }
      }
      return labels;
    },
  });

  // A missing label is not authorization to follow or display the foreign key.
  const pending = enabled && (query.isPending || (!query.isFetchedAfterMount && query.isFetching));
  const failed = enabled && query.isError && !recordUnavailable(query.error);
  const label = (id?: string | null) =>
    enabled && !pending && query.isSuccess && id ? query.data.get(id) : undefined;
  return { label, pending, failed, retry: query.refetch };
}
