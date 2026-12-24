'use client';
import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';

export function useBaseCurrency() {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const canReadSettings = useAuthStore(s => s.hasPermission('settings:read'));
  return useQuery({
    queryKey: ['dashboard-base-currency', tenant, user, canReadSettings],
    enabled: Boolean(tenant && user && canReadSettings),
    retry: false,
    queryFn: async () => {
      const response = await fetch('/api/finance/currencies', { cache: 'no-store' });
      if (!response.ok) return null;
      const json = await response.json();
      const rows: { isBase?: boolean; code?: string }[] = json?.data?.data ?? json?.data ?? [];
      return rows.find(c => c.isBase)?.code ?? null;
    },
  });
}
