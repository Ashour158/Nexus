import { useQuery } from '@tanstack/react-query';
import type { Activity, PaginatedResult } from '@nexus/shared-types';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { nextSteps, type RegisterDeal } from './register-data';

import { collectPages } from '@/lib/collect-pages';
import { lookup } from '@/lib/lookup';

export async function nextActivity(dealId: string, signal: AbortSignal) {
  let best: Activity | undefined;
  for (let page = 1; ; page++) {
    const result = await apiClients.activities.get<PaginatedResult<Activity>>('/activities', {
      params: { dealId, limit: 100, page }, signal,
    });
    if (result.page && result.page !== page) throw new Error('Activity page mismatch');
    best = nextSteps(best ? [best, ...result.data] : result.data).get(dealId);
    if (!result.hasNextPage && page >= (result.totalPages ?? (Math.ceil(result.total / result.limit) || 1))) return best ?? null;
    if (!result.data.length) throw new Error('Incomplete activity list');
  }
}

export async function nextActivities(dealIds: string[], signal: AbortSignal) {
  const result: Record<string, Activity | null> = {};
  for (let i = 0; i < dealIds.length; i += 100) {
    const batch = dealIds.slice(i, i + 100);
    const rows = await collectPages<Activity>(page =>
      apiClients.activities.get<PaginatedResult<Activity>>('/activities', {
        params: { dealIds: batch.join(','), nextPerDeal: '1', status: 'OPEN', page, limit: 100 }, signal,
      }), signal);
    if (rows.data.some(row => !row.dealId || !batch.includes(row.dealId))) {
      throw new Error('Activity selection changed. Refresh the register.');
    }
    const upcoming = nextSteps(rows.data);
    for (const id of batch) result[id] = upcoming.get(id) ?? null;
  }
  return result;
}

export function useDealContext(deals: RegisterDeal[]) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const canReadAccounts = useAuthStore(s => s.hasPermission('accounts:read'));
  const accountIds = [...new Set(deals.filter(d => !d.accountName && !d.account?.name).map(d => d.accountId).filter(Boolean))].sort();
  const dealIds = deals.map(d => d.id).sort();
  const accounts = useQuery({
    queryKey: ['accounts', 'list', 'deal-context', tenant, user, accountIds],
    queryFn: async ({ signal }) => {
      if (process.env.NODE_ENV === 'development') return lookup(accountIds, async id => {
        const account = await apiClients.accounts.get<{ name: string }>('/accounts/' + encodeURIComponent(id), { signal, quietAccessDenied: true });
        return account.name;
      }, signal);
      const labels = new Map<string, string>();
      for (let start = 0; start < accountIds.length; start += 30) {
        const ids = accountIds.slice(start, start + 30);
        const rows = await apiClients.accounts.get<Array<{ id: string; name: string }>>('/accounts/reference-labels', {
          params: { ids: ids.join(',') }, signal,
        });
        for (const row of rows) if (ids.includes(row.id)) labels.set(row.id, row.name);
      }
      return Object.fromEntries(labels);
    },
    enabled: canReadAccounts && accountIds.length > 0,
    staleTime: 60_000,
  });
  const activities = useQuery({
    queryKey: ['activities', 'list', 'deal-context', tenant, user, dealIds],
    queryFn: ({ signal }) => nextActivities(dealIds, signal),
    enabled: dealIds.length > 0,
    staleTime: 30_000,
  });
  const steps = new Map<string, Activity>();
  const scheduled = new Map<string, boolean>();
  for (const [id, activity] of Object.entries(activities.data ?? {})) {
    if (activity) steps.set(id, activity);
    scheduled.set(id, !!activity);
  }
  return { accounts: new Map(Object.entries(canReadAccounts ? accounts.data ?? {} : {})), steps, scheduled,
    complete: activities.isSuccess, accountsLoaded: !canReadAccounts || accounts.isSuccess };
}
