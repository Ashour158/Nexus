'use client';
import { useEffect, useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';

export function useTerm(key: string, fallback: string) {
  const tenant = useAuthStore((s) => s.tenantId);
  const [entry, setEntry] = useState<{ tenant: string; name: string }>();
  useEffect(() => {
    if (!tenant) return;
    let controller: AbortController;
    const refresh = () => {
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      void fetch('/bff/auth/me/workspace-navigation', { signal, cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((body) => {
          const label = body?.data?.[key];
          if (!signal.aborted) setEntry({ tenant, name: typeof label === 'string' ? label.trim() : '' });
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener('nexus-navigation', refresh);
    return () => {
      controller.abort();
      window.removeEventListener('nexus-navigation', refresh);
    };
  }, [tenant, key]);
  return (entry && entry.tenant === tenant && entry.name) || fallback;
}
export function useDealTerms() {
  const plural = useTerm('termDeals', 'Deals');
  return { plural, singular: plural === 'Deals' ? 'deal' : plural.replace(/s$/i, '') || plural };
}
