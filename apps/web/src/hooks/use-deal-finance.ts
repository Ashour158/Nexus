import { useQuery } from '@tanstack/react-query';
import type { PaginatedResult } from '@nexus/shared-types';
import { apiClients } from '@/lib/api-client';
import { collectPages } from '@/lib/collect-pages';
import { useAuthStore } from '@/stores/auth.store';

export function useDealFinance<T extends { id: string; dealId: string }>(kind: 'quotes' | 'orders', dealId: string) {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  return useQuery({
    queryKey: [kind, 'deal', dealId, tenant, actor],
    enabled: !!dealId,
    retry: false,
    queryFn: async ({ signal }) => {
      let hierarchyUnavailable = false;
      const ledger = await collectPages<T>(async page => {
        const result = await apiClients.finance.get<PaginatedResult<T> & { hierarchyUnavailable?: boolean }>('/' + kind, {
          params: { dealId, page, limit: 50 }, signal,
        });
        if (result.page !== page || !Number.isSafeInteger(result.total) || result.total < 0 ||
            !Array.isArray(result.data) || result.data.some(row => !row.id || row.dealId !== dealId)) {
          throw new Error('Invalid deal ledger. Refresh to try again.');
        }
        if (page > 1 && hierarchyUnavailable !== Boolean(result.hierarchyUnavailable)) {
          throw new Error('Team coverage changed during loading. Retry the ledger.');
        }
        hierarchyUnavailable = Boolean(result.hierarchyUnavailable);
        return result;
      }, signal);
      return { ...ledger, hierarchyUnavailable };
    },
  });
}
