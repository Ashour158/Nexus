import { useQuery } from '@tanstack/react-query';
import type { Activity, PaginatedResult } from '@nexus/shared-types';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { nextSteps, type RegisterDeal } from './register-data';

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

export function useDealContext(deals: RegisterDeal[]) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const accountIds = [...new Set(deals.filter(d => !d.accountName && !d.account?.name).map(d => d.accountId).filter(Boolean))].sort();
  const dealIds = deals.map(d => d.id).sort();
  const accounts = useQuery({
    queryKey: ['accounts', 'list', 'deal-context', tenant, user, accountIds],
    queryFn: ({ signal }) => lookup(accountIds, async id => {
      const account = await apiClients.accounts.get<{ name: string }>('/accounts/' + encodeURIComponent(id), { signal });
      return account.name;
    }, signal),
    enabled: accountIds.length > 0,
    staleTime: 60_000,
  });
  const activities = useQuery({
    queryKey: ['activities', 'list', 'deal-context', tenant, user, dealIds],
    queryFn: ({ signal }) => lookup(dealIds, id => nextActivity(id, signal), signal),
    enabled: dealIds.length > 0,
    staleTime: 30_000,
  });
  const steps = new Map<string, Activity>();
  const scheduled = new Map<string, boolean>();
  for (const [id, activity] of Object.entries(activities.data ?? {})) {
    if (activity) steps.set(id, activity);
    scheduled.set(id, !!activity);
  }
  return { accounts: new Map(Object.entries(accounts.data ?? {})), steps, scheduled,
    complete: activities.isSuccess, accountsLoaded: accounts.isSuccess };
}
