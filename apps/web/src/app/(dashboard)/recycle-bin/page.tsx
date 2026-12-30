'use client';

import { ModuleGate } from '@/components/layout/module-gate';
import { useAuthStore } from '@/stores/auth.store';
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useConfirm } from '@/hooks/use-confirm';
import { notify } from '@/lib/toast';
import { formatDateTime } from '@/lib/format';
import { Trash2, RefreshCw, Shield } from 'lucide-react';
import {
  CRMEmptyState,
  CRMFilterPills,
  CRMModuleShell,
  CRMPageHeader,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';

interface RecycleItem {
  id: string;
  module: string;
  label: string;
  deletedByName?: string | null;
  deletedAt: string;
  purgeAfter?: string;
  archiveHeldAt?: string | null;
}

export default function RecycleBinPage() {
  const actor = useAuthStore(s => JSON.stringify([s.tenantId, s.userId]));
  return <ModuleGate path="/recycle-bin"><RecycleItems key={actor} actor={actor} /></ModuleGate>;
}

function RecycleItems({ actor }: { actor: string }) {
  const [moduleFilter, setModuleFilter] = useState<string>('');
  const queryClient = useQueryClient();
  const { confirm, ConfirmDialog } = useConfirm();

  const [page, setPage] = useState(1);
  const canHold = useAuthStore(s => s.hasPermission('data:admin') && s.roles.includes('SUPER_ADMIN'));
  const canReadBin = useAuthStore(s => s.hasPermission('data:read'));
  const hasPermission = useAuthStore(s => s.hasPermission);
  const canRecover = useAuthStore(s => s.hasPermission('leads:read') && s.hasPermission('leads:update'));
  const showLeads = !canReadBin && canRecover;
  const archived = useQuery({
    enabled: showLeads,
    queryKey: ['recycle-bin', actor, 'lead-archive', page],
    queryFn: () => apiClients.crm.get<{ data: {id: string; firstName?: string; lastName?: string; deletedByName?: string; archiveHeldAt?: string | null; deletedAt: string}[]; total: number }>(
      '/leads', { params: { archived: 'true', page, limit: 100 } }),
  });
  const { data, isLoading, isError } = useQuery({
    enabled: canReadBin,
    queryKey: ['recycle-bin', actor, moduleFilter, page],
    queryFn: () => apiClients.crm.get<{ items: RecycleItem[]; total: number }>(
      '/recycle-bin', { params: { module: moduleFilter || undefined, page, pageSize: 100 } }
    ),
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['recycle-bin'] });
  const restoreMutation = useMutation({
    mutationFn: (item: RecycleItem) => apiClients.crm.post(
      (showLeads ? '/leads/' : '/recycle-bin/' + item.module + '/') + encodeURIComponent(item.id) + '/restore', {}
    ),
    onSuccess: (_, item) => {
      notify.success('Item restored');
      queryClient.invalidateQueries({ queryKey: [item.module] });
    },
    onSettled: refresh,
    onError: (err: Error) => notify.error('Restore failed', err.message),
  });

  const holdMutation = useMutation({
    mutationFn: (item: RecycleItem) => apiClients.crm.post(
      '/recycle-bin/' + item.module + '/' + encodeURIComponent(item.id) + '/hold', {
        deletedAt: item.deletedAt, previous: item.archiveHeldAt ?? null,
        reason: item.archiveHeldAt ? 'Review completed' : 'Retention review',
      }
    ),
    onSuccess: (_, item) => notify.success(item.archiveHeldAt ? 'Hold released' : 'Archive hold placed'),
    onSettled: refresh,
    onError: (err: Error) => notify.error('Hold change failed', err.message),
  });

  const items: RecycleItem[] = showLeads ? (archived.data?.data ?? []).map(row => ({
    ...row, module: 'leads', label: [row.firstName, row.lastName].filter(Boolean).join(' ') || 'Archived lead',
  })) : data?.items ?? [];
  const total = (showLeads ? archived.data?.total : data?.total) ?? 0;
  const unavailable = showLeads ? archived.isError : isError;
  const busy = holdMutation.isPending || restoreMutation.isPending;

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={Trash2}
        title="Recycle Bin"
        badges={<div className="flex items-center gap-2 text-sm text-on-surface-variant">
          <Shield className="h-4 w-4" />
          Archived records stay available until an authorized purge. A hold blocks both restoration and deletion.
        </div>}
      />

      {canReadBin && <CRMToolbar>
        <CRMFilterPills
          value={moduleFilter}
          onChange={value => { setPage(1); setModuleFilter(value); }}
          options={[
            { value: '', label: 'All' },
            ...['leads', 'contacts', 'accounts', 'deals'].filter(m => hasPermission(m + ':read')).map((value) => ({
              value,
              label: value.charAt(0).toUpperCase() + value.slice(1),
            })),
          ]}
        />
      </CRMToolbar>}

      {unavailable && <p role="alert">{isError ? 'Some records could not be loaded. Refresh and try again.' : 'Archived leads could not be loaded. Refresh and try again.'}</p>}
      {(page > 1 || total > 100) && <div className="flex gap-4">
        <button disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        {total} archived records, page {page}
        <button disabled={page * 100 >= total} onClick={() => setPage(page + 1)}>Next</button>
      </div>}
      {(showLeads ? archived.isLoading : isLoading) ? (
        <p className="text-sm text-on-surface-variant">Loading…</p>
      ) : items.length === 0 ? (
        !unavailable && <CRMEmptyState icon={Trash2} title="Recycle bin is empty" />
      ) : (
        <CRMTableShell>
          <table className="w-full text-sm">
            <thead className="bg-surface-container-low text-left text-xs uppercase text-on-surface-variant">
              <tr>
                <th className="px-4 py-3">Module</th>
                <th className="px-4 py-3">Record</th>
                <th className="px-4 py-3">Deleted By</th>
                <th className="px-4 py-3">Deleted At</th>
                <th className="px-4 py-3">Eligible for deletion</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {items.map((item) => (
                <tr key={item.module + ':' + item.id} className="hover:bg-surface-container-low">
                  <td className="px-4 py-3 capitalize">{item.module}</td>
                  <td className="px-4 py-3">
                    {item.label}
                  </td>
                  <td className="px-4 py-3">{item.deletedByName || 'Unknown'}</td>
                  <td className="px-4 py-3 text-on-surface-variant">{formatDateTime(item.deletedAt)}</td>
                  <td className="px-4 py-3 text-on-surface-variant">
                    {item.archiveHeldAt ? 'On hold since ' + formatDateTime(item.archiveHeldAt)
                      : item.purgeAfter ? formatDateTime(item.purgeAfter) : '—'}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-2">
                      {!item.archiveHeldAt && hasPermission(item.module + ':update') && <button
                        onClick={() => restoreMutation.mutate(item)}
                        disabled={busy}
                        className="inline-flex items-center gap-1 rounded-md border border-outline-variant bg-surface px-2 py-1 text-xs hover:bg-surface-container-low"
                        title="Restore"
                      >
                        <RefreshCw className="h-3 w-3" /> Restore
                      </button>}
                      {canReadBin && canHold && <button
                        onClick={async () => {
                          const message = item.archiveHeldAt
                            ? 'Complete the review for “' + item.label + '”? This allows restoration and deletion after the retention period.'
                            : 'Place “' + item.label + '” on hold for retention review? This prevents restoration and permanent deletion.';
                          if (await confirm(message, item.archiveHeldAt ? 'Release hold' : 'Place hold')) holdMutation.mutate(item);
                        }}
                        disabled={busy}
                        className="inline-flex items-center gap-1 rounded-md border border-outline-variant bg-surface px-2 py-1 text-xs hover:bg-surface-container-low"
                      >
                        <Shield className="h-3 w-3" /> {item.archiveHeldAt ? 'Release hold' : 'Place hold'}
                      </button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CRMTableShell>
      )}
      {ConfirmDialog}
    </CRMModuleShell>
  );
}
