'use client';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api-client';
import { accessDenied } from '@/lib/access-denied';
import { useAuthStore } from '@/stores/auth.store';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

export function RecordReference({ path, label }: { path: string; label: string }) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const text = useWorkspaceLabel();
  const permission = path.split('/')[1] + ':read';
  const allowed = useAuthStore(s => s.hasPermission(permission)) &&
    /^\/(leads|contacts|accounts|deals)\/[a-zA-Z0-9_-]+$/.test(path);
  const record = useQuery({
    queryKey: ['reference', tenant, user, path],
    enabled: allowed,
    queryFn: ({ signal }) => api.get<{ name?: string; firstName?: string; lastName?: string }>(
      path, { signal, quietAccessDenied: true }),
    retry: false,
  });
  // Broad module read access does not imply that the linked record is shared.
  if (!allowed || accessDenied(record.error)) return <span>{text('Restricted record')}</span>;
  if (record.isFetching || record.isLoading) return <span>{text('Checking access…')}</span>;
  if (!record.isSuccess || !record.data) return <span>{text('Record unavailable')}</span>;
  const value = record.data;
  return <Link href={path} className="font-semibold text-primary hover:underline">
    {value.name || [value.firstName, value.lastName].filter(Boolean).join(' ') || label}
  </Link>;
}
