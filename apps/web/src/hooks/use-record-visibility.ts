'use client';

import { useQuery } from '@tanstack/react-query';
import { api, apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { recordUnavailable } from '@/lib/finance-read';

export type RecordCollection = 'accounts' | 'contacts' | 'deals' | 'leads' | 'orders' | 'quotes';

// Restrict the lookup to a single validated route segment. An absent key,
// unshared record and a denied grant must never trigger a detail query.
export function useRecordVisibility(collection: RecordCollection, id?: string | null) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const roles = useAuthStore(s => s.roles);
  const grants = useAuthStore(s => s.permissions);
  const finance = collection === 'quotes' || collection === 'orders';
  const permitted = useAuthStore(s => s.hasPermission((finance ? 'quotes' : collection) + ':read'));
  const valid = !!id && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
  const preview = process.env.NODE_ENV === 'development';
  const check = useQuery({
    queryKey: ['record-visibility', tenant, user, roles, grants, collection, id],
    enabled: valid && permitted && !preview,
    queryFn: async ({ signal }) => {
      const result = await (finance ? apiClients.finance : api).get<{ readable: boolean }>(
        '/' + collection + '/' + id + '/visibility', { signal, quietAccessDenied: true });
      if (typeof result?.readable !== 'boolean') throw new Error('Invalid visibility response');
      return result.readable;
    },
    gcTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: false,
  });
  // Development preview routes have no sharing index. The detail routes
  // remain authoritative regardless of the optional preflight.
  const denied = !valid || !permitted || recordUnavailable(check.error);
  const pending = !denied && !preview && (check.isPending || !check.isFetchedAfterMount && check.isFetching);
  const failed = !denied && !preview && check.isError;
  const readable = !denied && !pending && !failed && (preview || check.data === true);
  return { readableId: readable && id ? id : '', pending, failed, retry: check.refetch,
    canRecheck: valid && permitted && !preview };
}

export function useReadableId(collection: RecordCollection, id?: string | null) {
  return useRecordVisibility(collection, id).readableId;
}
