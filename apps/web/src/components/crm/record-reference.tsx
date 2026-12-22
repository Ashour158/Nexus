'use client';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

export function RecordReference({ path, label }: { path: string; label: string }) {
  const tenant = useAuthStore((s) => s.tenantId);
  const user = useAuthStore((s) => s.userId);
  const permission = path.split('/')[1] + ':read';
  const allowed = useAuthStore((s) => s.hasPermission(permission));
  const record = useQuery({
    queryKey: ['reference', tenant, user, path],
    enabled: allowed && /^\/(leads|contacts|accounts|deals)\/[a-zA-Z0-9_-]+$/.test(path),
    queryFn: () => api.get<{ name?: string; firstName?: string; lastName?: string }>(path),
    retry: false,
  });
  const value = record.data;
  return (
    <>
      {value?.name ||
        [value?.firstName, value?.lastName].filter(Boolean).join(' ') ||
        (record.isError || !allowed ? 'Restricted ' + label.toLowerCase() : 'Open ' + label.toLowerCase())}
    </>
  );
}
