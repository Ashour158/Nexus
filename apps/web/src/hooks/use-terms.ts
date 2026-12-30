'use client';
import { useEffect, useState } from 'react';
import { workspaceTerms } from '@/lib/workspace-terms';
import { useAuthStore } from '@/stores/auth.store';

export function useTerm(key: string, fallback: string) {
  const tenant = useAuthStore((s) => s.tenantId);
  const user = useAuthStore((s) => s.userId);
  const [entry, setEntry] = useState<{ tenant: string; user: string; key: string; name: string }>();
  useEffect(() => {
    if (!tenant || !user) return;
    let revision = 0;
    const refresh = (change?: Event) => {
      const current = ++revision;
      void workspaceTerms(tenant, user, change).then(terms => {
        if (revision === current) setEntry({ tenant, user, key, name: terms[key] ?? '' });
      });
    };
    refresh();
    window.addEventListener('nexus-navigation', refresh);
    return () => {
      revision++;
      window.removeEventListener('nexus-navigation', refresh);
    };
  }, [tenant, user, key]);
  return (entry && entry.tenant === tenant && entry.user === user && entry.key === key && entry.name) || fallback;
}
export function useDealTerms() {
  const plural = useTerm('termDeals', 'Deals');
  return { plural, singular: plural === 'Deals' ? 'deal' : plural.replace(/s$/i, '') || plural };
}
