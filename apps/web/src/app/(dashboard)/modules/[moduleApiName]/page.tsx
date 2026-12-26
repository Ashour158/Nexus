'use client';
import { useAuthStore } from '@/stores/auth.store';

import { GroupReport } from './group-report';
import { useRecordColumns } from './record-columns';
import { RecordCorrections } from './record-corrections';
import { useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { Plus, Trash2, Pencil, Settings2, Search, Boxes } from 'lucide-react';
import { ExportButton } from '@/components/export/ExportButton';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Skeleton, TableSkeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { useConfirm } from '@/hooks/use-confirm';
import { notify } from '@/lib/toast';
import { DynamicRecordForm } from '@/components/modules/dynamic-record-form';
import {
  useCustomModules,
  useModuleFields,
  useModuleLayouts,
  useModuleRecords,
  useCreateRecord,
  useUpdateRecord,
  useDeleteRecord,
  useArchiveRecord,
  ValidationError,
  type CustomRecord,
  type FieldIssue,
} from '@/hooks/use-custom-modules';

export default function ModuleRecordsPage() {
  const allowed = useAuthStore(s => s.hasPermission('data:read'));
  const { moduleApiName } = useParams<{ moduleApiName: string }>();
  const scope = useAuthStore(s => JSON.stringify([s.tenantId, s.userId, s.roles, s.permissions, moduleApiName]));
  if (!allowed) return <p className="p-6" role="alert">Ask your administrator for access to custom module records.</p>;
  return <ReadablePage key={scope} />;
}

function ReadablePage() {
  const params = useParams<{ moduleApiName: string }>();
  const apiName = params.moduleApiName;
  const canWrite = useAuthStore(s => s.hasPermission('data:update') && s.hasPermission('data:read'));

  const { data: modules, isLoading: modulesLoading, isError: catalogError } = useCustomModules();
  const mod = useMemo(() => modules?.find((m) => m.apiName === apiName), [modules, apiName]);
  const moduleId = mod?.id;

  const [search, setSearch] = useState('');
  const [selected,setSelected] = useState<CustomRecord[]>([]);
  const canConfigure = useAuthStore(s => s.isAdmin() && s.hasPermission('settings:update'));
  const [archived, setArchived] = useState(false);
  const archive = useArchiveRecord(moduleId ?? '');
  const [page, setPage] = useState(1);
  const { data: fields, isLoading: fieldsLoading, isError: fieldsError, refetch: retryFields } = useModuleFields(moduleId);
  const { data: layouts, isError: layoutsError, isLoading: layoutsLoading, refetch: retryLayouts } = useModuleLayouts(moduleId);
  const { data: records, isLoading: recordsLoading, isError: recordsError, refetch: retryRecords } = useModuleRecords(moduleId, { page, pageSize: 25, filter: search, archived });

  const createRecord = useCreateRecord(moduleId ?? '');
  const updateRecord = useUpdateRecord(moduleId ?? '');
  const deleteRecord = useDeleteRecord(moduleId ?? '');
  const { confirm, ConfirmDialog } = useConfirm();

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<CustomRecord | null>(null);
  const [issues, setIssues] = useState<FieldIssue[]>([]);

  const layout = layouts?.find(item => item.isDefault) ?? layouts?.[0];
  const { columns, picker } = useRecordColumns(moduleId, fields ?? []);

  const openCreate = () => {
    setEditing(null);
    setIssues([]);
    setFormOpen(true);
  };
  const openEdit = (record: CustomRecord) => {
    setEditing(record);
    setIssues([]);
    setFormOpen(true);
  };

  const handleSubmit = async (values: Record<string, unknown>) => {
    setIssues([]);
    try {
      if (editing) {
        await updateRecord.mutateAsync({ recordId: editing.id, values });
        notify.success('Record updated');
      } else {
        await createRecord.mutateAsync(values);
        notify.success('Record created');
      }
      setFormOpen(false);
    } catch (err) {
      if (err instanceof ValidationError) {
        setIssues(err.issues);
        notify.error('Please fix the highlighted fields');
      } else {
        notify.error('Could not save record', err instanceof Error ? err.message : undefined);
      }
    }
  };

  const handleDelete = async (record: CustomRecord) => {
    const ok = await confirm('Delete this record? This cannot be undone.', 'Delete record?');
    if (!ok) return;
    try {
      await deleteRecord.mutateAsync(record.id);
      setSelected([]);
      if (records?.data.length === 1 && page > 1) setPage(page - 1);
      notify.success('Record deleted');
    } catch (err) {
      notify.error('Could not delete record', err instanceof Error ? err.message : undefined);
    }
  };

  if (catalogError) return <p className="p-6" role="alert">Could not load custom modules. Please try again.</p>;

  if (modulesLoading || fieldsLoading || layoutsLoading) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-4 h-64" />
      </div>
    );
  }

  if (!mod) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        <EmptyState icon="Search" title="Module unavailable" description="This module may have been removed or restricted to another team."
          cta={canConfigure ? { label: 'Module Builder', href: '/settings/modules' } : undefined} />
      </div>
    );
  }

  if (fieldsError || layoutsError) return (
    <div className="p-6" role="alert">
      Could not load this module’s fields or layout. <Button variant="secondary" onClick={() => {
        if (fieldsError) void retryFields();
        if (layoutsError) void retryLayouts();
      }}>Retry</Button>
    </div>
  );

  if (!fields?.length) return (
    <div className="p-6" role="status">
      No fields are available for {mod.pluralLabel}. {canConfigure
        ? <Link className="text-primary underline" href={`/settings/modules/${mod.id}`}>Configure fields</Link>
        : 'Ask your administrator for help.'}
    </div>
  );

  const rows = records?.data ?? [];
  const total = records?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / 25));

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-on-surface">
            <span>{mod.icon || <Boxes className="text-primary" aria-hidden="true" />}</span> {mod.pluralLabel}
          </h1>
          {mod.description && <p className="mt-1 text-sm text-on-surface-variant">{mod.description}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canConfigure && <Link href={`/settings/modules/${mod.id}`}>
            <Button variant="secondary"><Settings2 className="h-4 w-4" /> Configure</Button>
          </Link>}
          {!archived && !search && <ExportButton module="custom-records" filters={{ moduleId: mod.id }} />}
          {canWrite && <Button onClick={openCreate}><Plus className="h-4 w-4" /> New {mod.label.toLowerCase()}</Button>}
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {picker}
        <Button variant="secondary" onClick={() => { setSelected([]); setArchived(!archived); setPage(1); }}>
          {archived ? 'Active records' : 'Archived records'}
        </Button>
        <div className="relative min-w-40 max-w-xs flex-1">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
          <Input value={search} onChange={(e) => { setSelected([]); setSearch(e.target.value); setPage(1); }} aria-label="Search records" placeholder="Search records…" className="ps-8" />
        </div>
      </div>

      {!archived && <GroupReport moduleId={mod.id} fields={fields ?? []} />}
      {canWrite && !recordsError && !archived && selected.length > 0 && <RecordCorrections key={selected.map(row => row.id).join(',')}
        moduleId={mod.id} rows={selected} fields={fields ?? []} clear={() => setSelected([])} />}
      {recordsError ? (
        <div className="p-4" role="alert">
          Could not load these records. <Button variant="secondary" onClick={() => void retryRecords()}>Retry</Button>
        </div>
      ) : recordsLoading ? (
        <TableSkeleton rows={5} cols={Math.max(2, columns.length)} />
      ) : rows.length === 0 ? (
        archived ? <p>No archived records</p> : !canWrite ? <p>No visible records</p> : <EmptyState icon="FileText" title="No records" description="Create the first record for this module." cta={{ label: `New ${mod.label.toLowerCase()}`, onClick: openCreate }} />
      ) : (
        <div className="max-w-full overflow-x-auto rounded-xl border border-outline-variant bg-surface">
          <table className="w-full text-sm">
            <thead className="border-b border-outline-variant bg-surface-container-low text-left text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                {canWrite && !archived && <th className="px-3"><input aria-label="Select this page" type="checkbox"
                  checked={rows.every(row => selected.some(item => item.id === row.id))}
                  onChange={e => setSelected(e.target.checked ? rows : [])} /></th>}
                {columns.map((f) => (
                  <th key={f.id} className="whitespace-nowrap px-4 py-3" scope="col">{f.label}</th>
                ))}
                {canWrite && <th className="px-4 py-3 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {rows.map((record) => (
                <tr key={record.id} className="hover:bg-surface-container-low">
                  {canWrite && !archived && <td className="px-3"><input type="checkbox" aria-label={'Select ' + record.id}
                    checked={selected.some(item => item.id === record.id)}
                    onChange={e => setSelected(e.target.checked ? [...selected,record] : selected.filter(item => item.id !== record.id))} /></td>}
                  {columns.map((f, idx) => (
                    <td key={f.id} className="px-4 py-3 text-on-surface">
                      {idx === 0 && !archived ? (
                        <Link
                          href={`/modules/${apiName}/${record.id}`}
                          className="font-medium text-primary hover:underline"
                        >
                          {formatCell(record.values[f.apiName], 'Open record')}
                        </Link>
                      ) : (
                        formatCell(record.values[f.apiName])
                      )}
                    </td>
                  ))}
                  {canWrite && <td className="px-4 py-3 text-right">
                    <div className="flex items-center justify-end gap-1">
                      <Button size="sm" variant="secondary" disabled={archive.isPending}
                        onClick={() => archive.mutate({ id: record.id, archived: !archived }, {
                          onSuccess: () => {
                            setSelected([]);
                            if (rows.length === 1 && page > 1) setPage(page - 1);
                          },
                          onError: () => notify.error('Could not change archive status'),
                        })}>
                        {archived ? 'Restore' : 'Archive'}
                      </Button>
                      {!archived && <>
                      <button type="button" onClick={() => openEdit(record)} className="rounded p-1.5 text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface" aria-label="Edit record">
                        <Pencil className="h-4 w-4" />
                      </button>
                      <button type="button" onClick={() => handleDelete(record)} className="rounded p-1.5 text-on-surface-variant hover:bg-error-container hover:text-error" aria-label="Delete record">
                        <Trash2 className="h-4 w-4" />
                      </button>
                      </>}
                    </div>
                  </td>}
                </tr>
              ))}
            </tbody>
          </table>
          {totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-outline-variant px-4 py-3 text-sm">
              <span className="text-on-surface-variant">{total} records</span>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => { setSelected([]); setPage((p) => p - 1); }}>Previous</Button>
                <span className="text-on-surface-variant">Page {page} / {totalPages}</span>
                <Button variant="secondary" size="sm" disabled={page >= totalPages} onClick={() => { setSelected([]); setPage((p) => p + 1); }}>Next</Button>
              </div>
            </div>
          )}
        </div>
      )}

      <Modal open={formOpen} onClose={() => setFormOpen(false)} title={editing ? `Edit ${mod.label.toLowerCase()}` : `New ${mod.label.toLowerCase()}`} size="xl">
        <DynamicRecordForm
          fields={fields ?? []}
          layout={layout}
          initialValues={editing?.values}
          issues={issues}
          submitting={createRecord.isPending || updateRecord.isPending}
          submitLabel={editing ? 'Save changes' : 'Create record'}
          onSubmit={handleSubmit}
          onCancel={() => setFormOpen(false)}
        />
      </Modal>
      {ConfirmDialog}
    </div>
  );
}

function formatCell(value: unknown, fallback = '—'): string {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ') || fallback;
  return String(value);
}
