import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import type { Contact, Deal, PaginatedResult, TimelineEvent } from '@nexus/shared-types';
import type {
  CreateContactInput,
  UpdateContactInput,
} from '@nexus/validation';
import { api, apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';
import { recordUnavailable } from '@/lib/finance-read';

/**
 * React Query hooks for the Contacts domain.
 *
 * The original hook exposed only a minimal reference-data lookup; this file
 * extends it with the full CRUD set so the `/contacts` page can drive the
 * table, slide-overs and delete confirmations directly from cache.
 */

export const contactKeys = {
  all: ['contacts'] as const,
  lists: () => [...contactKeys.all, 'list'] as const,
  list: (f: Record<string, unknown>) => [...contactKeys.lists(), f] as const,
  details: () => [...contactKeys.all, 'detail'] as const,
  detail: (id: string) => [...contactKeys.details(), id] as const,
};

export interface ContactListFilters {
  page?: number;
  limit?: number;
  search?: string;
  accountId?: string;
  ownerId?: string;
  sortBy?: 'firstName' | 'lastName' | 'email' | 'createdAt';
  sortDir?: 'asc' | 'desc';
}

type ContactListResponse = PaginatedResult<Contact>;

// Access can change while an editor is open. A failed refresh leaves the
// previous data in React Query unless it is explicitly removed.
export function forgetContact(client: QueryClient, id: string) {
  client.removeQueries({ queryKey: contactKeys.detail(id) });
  client.removeQueries({ queryKey: ['contacts', id] });
  client.removeQueries({ queryKey: ['account-relations', 'related-accounts', id] });
  client.removeQueries({ queryKey: ['activities', 'list', { contactId: id }] });
  void client.cancelQueries({ queryKey: contactKeys.lists() });
  client.setQueriesData<ContactListResponse>({ queryKey: contactKeys.lists() }, page => {
    if (!page?.data?.some(row => row.id === id)) return page;
    return { ...page, data: page.data.filter(row => row.id !== id), total: Math.max(0, page.total - 1) };
  });
  void client.invalidateQueries({ queryKey: contactKeys.lists() });
}

export function useContacts(filters: ContactListFilters = {}) {
  const normalized = {
    page: filters.page ?? 1,
    limit: filters.limit ?? 25,
    search: filters.search?.trim() || undefined,
    accountId: filters.accountId,
    ownerId: filters.ownerId,
    sortBy: filters.sortBy,
    sortDir: filters.sortDir,
  };
  return useQuery<ContactListResponse>({
    queryKey: contactKeys.list(normalized),
    queryFn: () =>
      apiClients.contacts.get<ContactListResponse>('/contacts', { params: normalized }),
    staleTime: 30_000,
    placeholderData: (prev) => prev,
  });
}

export function useContact(id: string) {
  return useQuery<Contact>({
    queryKey: contactKeys.detail(id),
    queryFn: ({ signal }) => apiClients.contacts.get<Contact>(`/contacts/${id}`, { signal, quietAccessDenied: true }),
    enabled: Boolean(id),
    retry: (count, error) => !recordUnavailable(error) && count < 2,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
}

export function useCreateContact() {
  const qc = useQueryClient();
  return useMutation<Contact, Error, CreateContactInput>({
    mutationFn: (data) => apiClients.contacts.post<Contact>('/contacts', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: contactKeys.lists() });
      notify.success('Contact created');
    },
    onError: (err) => {
      notify.error('Failed to create contact', err.message);
    },
  });
}

export function useUpdateContact() {
  const qc = useQueryClient();
  return useMutation<
    Contact,
    Error,
    { id: string; data: UpdateContactInput; revision?: string }
  >({
    gcTime: 0,
    mutationFn: ({ id, data, revision }) => apiClients.contacts.patch<Contact>(`/contacts/${id}`, data, {
      quietAccessDenied: true,
      ...(revision && { headers: { 'If-Match': JSON.stringify(revision) } }),
    }),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: contactKeys.detail(id) });
      qc.invalidateQueries({ queryKey: contactKeys.lists() });
      notify.success(_d ? 'Contact updated' : 'Change submitted for review');
    },
    onError: (err, { id }) => {
      if (recordUnavailable(err)) {
        forgetContact(qc, id);
        return;
      }
      notify.error('Failed to update contact', err.message);
    },
  });
}

export function useContactDeals(
  contactId: string,
  opts: { page?: number; limit?: number } = {}
) {
  return useQuery({
    queryKey: [...contactKeys.detail(contactId), 'deals', opts] as QueryKey,
    queryFn: () =>
      api.get<{ data: Deal[]; total: number }>(`/contacts/${contactId}/deals`, {
        params: { page: opts.page ?? 1, limit: opts.limit ?? 25 },
      }),
    enabled: Boolean(contactId),
  });
}

export function useContactTimeline(contactId: string) {
  return useInfiniteQuery({
    queryKey: [...contactKeys.detail(contactId), 'timeline'] as QueryKey,
    queryFn: ({ pageParam }) =>
      api.get<{ events: TimelineEvent[]; nextCursor: string | null }>(
        `/contacts/${contactId}/timeline`,
        { params: { cursor: pageParam } }
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: Boolean(contactId),
  });
}

export function useDeleteContact() {
  const qc = useQueryClient();
  interface DelCtx {
    previous: Array<[QueryKey, ContactListResponse | undefined]>;
  }
  return useMutation<void, Error, string, DelCtx>({
    mutationFn: (id) => apiClients.contacts.delete<void>(`/contacts/${id}`),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: contactKeys.lists() });
      const previous = qc.getQueriesData<ContactListResponse>({
        queryKey: contactKeys.lists(),
      });
      qc.setQueriesData<ContactListResponse>(
        { queryKey: contactKeys.lists() },
        (old) => {
          if (!old || !Array.isArray(old.data)) return old;
          return {
            ...old,
            data: old.data.filter((c) => c.id !== id),
            total: Math.max(0, (old.total ?? 1) - 1),
          };
        }
      );
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      ctx?.previous.forEach(([key, data]) => {
        if (data !== undefined) qc.setQueryData(key, data);
      });
      notify.error('Failed to delete contact');
    },
    onSettled: (_d, _e, id) => {
      qc.removeQueries({ queryKey: contactKeys.detail(id) });
      qc.invalidateQueries({ queryKey: contactKeys.lists() });
      if (!_e) notify.success('Contact deleted');
    },
  });
}
