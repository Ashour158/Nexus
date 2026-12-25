'use client';
import { useAuthStore } from '@/stores/auth.store';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, Pencil, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Skeleton } from '@/components/ui/skeleton';
import { DynamicRecordForm } from '@/components/modules/dynamic-record-form';
import { useConfirm } from '@/hooks/use-confirm';
import { notify } from '@/lib/toast';
import {
  useCustomModules,
  useDeleteRecord,
  useModuleFields,
  useModuleLayouts,
  useModuleRecord,
  useUpdateRecord,
  ValidationError,
  type FieldIssue,
} from '@/hooks/use-custom-modules';

function formatFieldValue(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export default function CustomModuleRecordDetailPage() {
  const allowed = useAuthStore(s => s.hasPermission('data:read'));
  const scope = useAuthStore(s => [s.tenantId, s.userId, ...s.permissions].join('/'));
  if (!allowed) return <p className="p-6" role="alert">Ask your administrator for access to custom module records.</p>;
  return <ReadablePage key={scope} />;
}

function ReadablePage() {
  const params = useParams<{ moduleApiName: string; recordId: string }>();
  const router = useRouter();
  const apiName = params.moduleApiName;
  const canWrite = useAuthStore(s => s.hasPermission('data:update') && s.hasPermission('data:read'));
  const recordId = params.recordId;

  const { data: modules, isLoading: modulesLoading, isError: catalogError } = useCustomModules();
  const mod = useMemo(() => modules?.find((m) => m.apiName === apiName), [modules, apiName]);
  const moduleId = mod?.id;

  const { data: fields } = useModuleFields(moduleId);
  const { data: layouts } = useModuleLayouts(moduleId);
  const { data: record, isLoading: recordsLoading, refetch, isFetching, isError } = useModuleRecord(moduleId, recordId);

  const updateRecord = useUpdateRecord(moduleId ?? '');
  const deleteRecord = useDeleteRecord(moduleId ?? '');
  const { confirm, ConfirmDialog } = useConfirm();

  const [editOpen, setEditOpen] = useState(false);
  const [issues, setIssues] = useState<FieldIssue[]>([]);

  const layout = layouts?.find((l) => l.isDefault) ?? layouts?.[0];

  async function handleUpdate(values: Record<string, unknown>) {
    if (!record) return;
    setIssues([]);
    try {
      await updateRecord.mutateAsync({ recordId: record.id, values });
      notify.success('Record updated');
      setEditOpen(false);
    } catch (err) {
      if (err instanceof ValidationError) {
        setIssues(err.issues);
        notify.error('Please fix the highlighted fields');
      } else {
        notify.error('Could not save record', err instanceof Error ? err.message : undefined);
      }
    }
  }

  async function handleDelete() {
    if (!record) return;
    const ok = await confirm('Delete this record permanently?', 'Delete record?');
    if (!ok) return;
    try {
      await deleteRecord.mutateAsync(record.id);
      notify.success('Record deleted');
      router.push(`/modules/${apiName}`);
    } catch (err) {
      notify.error('Could not delete record', err instanceof Error ? err.message : undefined);
    }
  }

  if (catalogError) return <p className="p-6" role="alert">Could not load custom modules. Please try again.</p>;

  if (modulesLoading || recordsLoading) {
    return (
      <div className="mx-auto max-w-5xl space-y-4 px-4 py-8 sm:px-6">
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  if (isError) return <p className="p-6" role="alert">Could not load this record. Please try again.</p>;
  if (!mod || !record) {
    return (
      <div className="mx-auto max-w-4xl space-y-4 px-4 py-12 sm:px-6">
        <h1 className="text-xl font-semibold text-on-surface">Record unavailable</h1>
        <p className="text-sm text-on-surface-variant">
          This record may have been archived, removed or shared with another team.
        </p>
        <Link href={`/modules/${apiName}`} className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline">
          <ArrowLeft className="h-4 w-4" />
          Back to {mod?.pluralLabel ?? apiName}
        </Link>
      </div>
    );
  }

  const fieldByApiName = new Map((fields ?? []).map((f) => [f.apiName, f]));
  const primaryField = (fields ?? [])[0];
  const recordTitle = primaryField
    ? formatFieldValue(record.values[primaryField.apiName])
    : record.id;

  const sections =
    layout && layout.sections.length > 0
      ? layout.sections
      : [
          {
            title: `${mod.label} Details`,
            columns: 2,
            fields: (fields ?? []).map((f) => f.apiName),
          },
        ];

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link
            href={`/modules/${apiName}`}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-on-surface-variant hover:text-primary"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {mod.pluralLabel}
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-on-surface">{recordTitle}</h1>
          <p className="text-xs text-on-surface-variant">
            ID: <span className="font-mono">{record.id}</span> · Updated{' '}
            {new Date(record.updatedAt).toLocaleString()}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {record.rollups && (
            <Button type="button" variant="secondary" disabled={isFetching} onClick={() => void refetch()}>
              {isFetching ? 'Rebuilding…' : 'Rebuild rollups'}
            </Button>
          )}
          {canWrite && <>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              setIssues([]);
              setEditOpen(true);
            }}
          >
            <Pencil className="mr-1.5 h-4 w-4" />
            Edit
          </Button>
          <Button type="button" variant="destructive" onClick={() => void handleDelete()}>
            <Trash2 className="mr-1.5 h-4 w-4" />
            Delete
          </Button>
          </>}
        </div>
      </header>

      <div className="space-y-4">
        {sections.map((section) => (
          <section
            key={section.title}
            className="rounded-xl border border-outline-variant bg-surface p-5"
          >
            <h2 className="mb-4 text-sm font-semibold text-on-surface">{section.title}</h2>
            <dl className="grid gap-4 sm:grid-cols-2">
              {section.fields.map((fieldKey) => {
                const meta = fieldByApiName.get(fieldKey);
                const rollup = record.rollups?.[fieldKey];
                return (
                  <div key={fieldKey} className="rounded-lg border border-outline-variant/50 bg-surface-container-lowest p-3">
                    <dt className="text-xs font-medium text-on-surface-variant">
                      {meta?.label ?? fieldKey}
                      {meta?.type === 'FORMULA' ? (
                        <span className="ms-1.5 rounded bg-surface-container-high px-1.5 py-0.5 text-[10px] uppercase">
                          Formula
                        </span>
                      ) : null}
                    </dt>
                    <dd className="mt-1 text-sm font-medium text-on-surface">
                      {rollup?.unavailable ?? formatFieldValue(record.values[fieldKey])} {rollup?.currency}
                      {rollup && <span className="block text-xs text-on-surface-variant">
                        Visible records · As of {new Date(rollup.asOf).toLocaleString()}
                      </span>}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
        ))}
      </div>

      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title={`Edit ${mod.label}`}
        size="xl"
      >
        <DynamicRecordForm
          fields={fields ?? []}
          layout={layout}
          initialValues={record.values}
          issues={issues}
          submitting={updateRecord.isPending}
          submitLabel="Save changes"
          onSubmit={handleUpdate}
          onCancel={() => setEditOpen(false)}
        />
      </Modal>
      {ConfirmDialog}
    </div>
  );
}
