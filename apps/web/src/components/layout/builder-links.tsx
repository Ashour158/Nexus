'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';
import { navigationVisible } from '@/config/navigation-visibility';

export function BuilderLinks() {
  const tr = useWorkspaceLabel();
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const allowed = useAuthStore(s => s.hasPermission?.('analytics:read'));
  const { data, refetch } = useQuery({
    queryKey: ['navigation-flags', tenant, user],
    enabled: !!tenant && !!user && allowed,
    queryFn: async ({ signal }) => {
      const response = await fetch('/bff/metadata/feature-flags/navigation', { signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Navigation unavailable');
      return (await response.json()).data as Record<string, boolean>;
    },
  });
  useEffect(() => {
    if (!allowed || !tenant || !user) return;
    const refresh = () => void refetch();
    window.addEventListener('nexus-navigation', refresh);
    return () => window.removeEventListener('nexus-navigation', refresh);
  }, [allowed, tenant, user, refetch]);
  if (!allowed || !data || !navigationVisible('/analytics', data)) return null;
  return (
    <nav aria-label={tr('Analytics tools')} className="flex flex-wrap gap-2 text-sm font-medium text-primary">
      <Link className="rounded-md border border-outline-variant px-3 py-2 hover:underline" href="/analytics/dashboards">{tr('Dashboard builder')}</Link>
      <Link className="rounded-md border border-outline-variant px-3 py-2 hover:underline" href="/analytics/reports/builder">{tr('Report builder')}</Link>
    </nav>
  );
}
