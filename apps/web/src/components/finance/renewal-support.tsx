'use client';

import { useQuery } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

const guidance = {
  ESCALATE: 'Escalate open support issues to Customer Success before sending a renewal offer.',
  REVIEW: 'Open support issues. Confirm the resolution plan with Customer Success before renewal.',
  NO_OPEN_CASES: 'No open support tickets for this account.',
};

export function RenewalSupport({ contract }: { contract: { id: string; accountId: string } }) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const permitted = useAuthStore(s => s.hasPermission('contracts:read') && s.hasPermission('accounts:read'));
  const enabled = !!(tenant && user && permitted && contract.id && contract.accountId);
  const check = useQuery({
    queryKey: ['renewal-support', tenant, user, contract.id, contract.accountId],
    enabled, retry: false, staleTime: 0, gcTime: 0, refetchOnMount: 'always', refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      const data = await apiClients.tickets.get<{ risk: keyof typeof guidance }>('/tickets/renewal-risk', {
        params: { contractId: contract.id, accountId: contract.accountId }, signal, quietAccessDenied: true,
      });
      if (!data || !Object.hasOwn(guidance, data.risk)) throw new Error('Support check unavailable.');
      return data.risk;
    },
  });
  if (enabled && check.isFetching) return <p role="status">Checking support issues…</p>;
  if (!enabled || check.isError || !check.data) {
    return <p role="status" className="text-warning">
      Support status unavailable. Check with Customer Success before sending an offer.{' '}
      {enabled && <button type="button" className="underline" onClick={() => void check.refetch()}>Retry support check</button>}
    </p>;
  }
  return <p role="status" className={check.data === 'NO_OPEN_CASES' ? 'text-on-surface-variant' : 'font-semibold text-warning'}>
    {guidance[check.data]}
  </p>;
}
