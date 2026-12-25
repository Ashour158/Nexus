'use client';

import { ModuleGate } from '@/components/layout/module-gate';
import { useAuthStore } from '@/stores/auth.store';
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useConfirm } from '@/hooks/use-confirm';
import { notify } from '@/lib/toast';
import { formatDateTime } from '@/lib/format';
import { Trash2, RefreshCw, AlertTriangle } from 'lucide-react';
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
  recordId: string;
  recordSnapshot: Record<string, unknown>;
  deletedBy: string;
  deletedAt: string;
  expiresAt: string;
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
  const canPurge = useAuthStore(s => s.hasPermission('data:admin'));
  const canReadBin = useAuthStore(s => s.hasPermission('data:read'));
  const hasPermission = useAuthStore(s => s.hasPermission);
  const canRecover = useAuthStore(s => s.hasPermission('leads:read') && s.hasPermission('leads:update'));
  const showLeads = !moduleFilter || moduleFilter === 'leads';
  const archived = useQuery({
    enabled: showLeads && canRecover,
    queryKey: ['recycle-bin', actor, 'lead-archive', page],
    queryFn: () => apiClients.crm.get<{ data: {id: string; firstName?: string; lastName?: string; deletedByName?: string; deletedAt: string}[]; total: number }>(
      '/leads', { params: { archived: 'true', page, limit: 100 } }),
  });
  const { data, isLoading, isError } = useQuery({
    enabled: canReadBin && moduleFilter !== 'leads',
    queryKey: ['recycle-bin', actor, moduleFilter],
    queryFn: () =>
      apiClients.data.get<{ data: RecycleItem[]; total: number }>(
        '/recycle',
        { params: { module: moduleFilter || undefined, page: 1, limit: 100 } }
      ),
  });

  const restoreMutation = useMutation({
    mutationFn: (item: RecycleItem) => item.module === 'leads'
      ? apiClients.crm.post(`/leads/${item.recordId}/restore`, {})
      : apiClients.data.post(`/recycle/${item.id}/restore`, {}),
    onSuccess: () => {
      notify.success('Item restored');
      queryClient.invalidateQueries({ queryKey: ['leads'] });
      queryClient.invalidateQueries({ queryKey: ['recycle-bin'] });
    },
    onError: (err: Error) => notify.error('Restore failed', err.message),
  });

  const purgeMutation = useMutation({
    mutationFn: (id: string) => apiClients.data.delete(`/recycle/${id}`),
    onSuccess: () => {
      notify.success('Item permanently deleted');
      queryClient.invalidateQueries({ queryKey: ['recycle-bin'] });
    },
    onError: (err: Error) => notify.error('Delete failed', err.message),
  });

  const items: RecycleItem[] = [
    ...(showLeads && canRecover ? archived.data?.data ?? [] : []).map(row => ({
      id: row.id, recordId: row.id, module: 'leads', recordSnapshot: row, deletedBy: row.deletedByName || 'Unknown',
      deletedAt: row.deletedAt, expiresAt: '',
    })),
    ...(canReadBin ? data?.data ?? [] : []).filter(row => !/^leads?$/i.test(row.module)),
  ];
  const unavailable = (showLeads && canRecover && archived.isError) || (canReadBin && isError);

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={Trash2}
        title="Recycle Bin"
        badges={<div className="flex items-center gap-2 text-sm text-on-surface-variant">
          <AlertTriangle className="h-4 w-4" />
          {canRecover && 'Archived leads remain recoverable. '}{canReadBin && 'Recycled items expire after 30 days.'}
        </div>}
      />

      <CRMToolbar>
        <CRMFilterPills
          value={moduleFilter}
          onChange={value => { setPage(1); setModuleFilter(value); }}
          options={[
            { value: '', label: 'All' },
            ...['leads', 'contacts', 'accounts', 'deals'].filter(m => m === 'leads' ? canRecover : canReadBin).map((value) => ({
              value,
              label: value.charAt(0).toUpperCase() + value.slice(1),
            })),
          ]}
        />
      </CRMToolbar>

      {unavailable && <p role="alert">{isError ? 'Some records could not be loaded. Refresh and try again.' : 'Archived leads could not be loaded. Refresh and try again.'}</p>}
      {canRecover && showLeads && (page > 1 || (archived.data?.total ?? 0) > 100) && <div className="flex gap-4">
        <button disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        Archived leads, page {page}
        <button disabled={page * 100 >= (archived.data?.total ?? 0)} onClick={() => setPage(page + 1)}>Next</button>
      </div>}
      {isLoading || archived.isLoading ? (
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
                <th className="px-4 py-3">Expires</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {items.map((item) => (
                <tr key={item.id} className="hover:bg-surface-container-low">
                  <td className="px-4 py-3 capitalize">{item.module}</td>
                  <td className="px-4 py-3">
                    {(item.recordSnapshot.name as string) ??
                      ([item.recordSnapshot.firstName, item.recordSnapshot.lastName].filter(Boolean).join(' ') || item.recordId)}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{item.module === 'leads' ? item.deletedBy : item.deletedBy.slice(0, 8)}</td>
                  <td className="px-4 py-3 text-on-surface-variant">{formatDateTime(item.deletedAt)}</td>
                  <td className="px-4 py-3 text-on-surface-variant">{item.expiresAt ? formatDateTime(item.expiresAt) : '—'}</td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-2">
                      {/^(accounts?|contacts?|deals?|leads?)$/i.test(item.module) && hasPermission(item.module.toLowerCase().replace(/s$/, '') + 's:update') && <button
                        onClick={() => restoreMutation.mutate(item)}
                        disabled={restoreMutation.isPending}
                        className="inline-flex items-center gap-1 rounded-md border border-outline-variant bg-surface px-2 py-1 text-xs hover:bg-surface-container-low"
                        title="Restore"
                      >
                        <RefreshCw className="h-3 w-3" /> Restore
                      </button>}
                      {canPurge && item.module !== 'leads' && <button
                        onClick={async () => {
                          if (await confirm('Permanently delete this item?', 'Delete Permanently')) {
                            purgeMutation.mutate(item.id);
                          }
                        }}
                        disabled={purgeMutation.isPending}
                        className="inline-flex items-center gap-1 rounded-md border border-error/30 bg-surface px-2 py-1 text-xs text-error hover:bg-error-container"
                        title="Delete forever"
                      >
                        <Trash2 className="h-3 w-3" /> Delete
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
