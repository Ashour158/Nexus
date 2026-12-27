'use client';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api-client';
import { useRecordVisibility, type RecordCollection } from '@/hooks/use-record-visibility';
import { recordUnavailable } from '@/lib/finance-read';
import { useAuthStore } from '@/stores/auth.store';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

export function RecordReference({ path, label }: { path: string; label: string }) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const roles = useAuthStore(s => s.roles);
  const grants = useAuthStore(s => s.permissions);
  const text = useWorkspaceLabel();
  const match = /^\/(leads|contacts|accounts|deals)\/([a-zA-Z0-9_-]+)$/.exec(path);
  const access = useRecordVisibility((match?.[1] ?? 'leads') as RecordCollection, match?.[2]);
  const record = useQuery({
    queryKey: ['reference', tenant, user, roles, grants, path],
    enabled: !!access.readableId,
    queryFn: ({ signal }) => api.get<{ name?: string; firstName?: string; lastName?: string }>(
      path, { signal, quietAccessDenied: true }),
    retry: false,
    gcTime: 0,
    refetchOnMount: 'always',
  });
  // Broad module read access does not imply that the linked record is shared.
  if (access.pending) return <span>{text('Checking access…')}</span>;
  const retry = (reload: () => unknown) => <span>
    <span>{text('Record unavailable')}</span>{' '}
    <button type="button" className="text-primary underline" onClick={() => void reload()}>
      {text('Retry record lookup')}
    </button>
  </span>;
  if (access.failed) return retry(access.retry);
  if (!access.readableId || recordUnavailable(record.error)) return <span>{text('Restricted record')}</span>;
  if (record.isFetching || record.isLoading) return <span>{text('Checking access…')}</span>;
  if (!record.isSuccess || !record.data) return retry(record.refetch);
  const value = record.data;
  return <Link href={path} className="font-semibold text-primary hover:underline">
    {value.name || [value.firstName, value.lastName].filter(Boolean).join(' ') || label}
  </Link>;
}
