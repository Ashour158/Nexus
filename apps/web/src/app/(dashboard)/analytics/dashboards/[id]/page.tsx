'use client';

import { type ReactElement, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, Plus, Share2 } from 'lucide-react';
import {
  useAddWidget,
  useDashboard,
  useUpdateDashboard,
  useBiActor,
  downloadReportExport,
  useDeleteWidget,
  useReorderWidgets,
  useUpdateWidget,
} from '@/hooks/use-bi';
import { useAuthStore } from '@/stores/auth.store';
import type { BiWidget } from '@/lib/bi-types';
import { WidgetCard } from '@/components/bi/widget-card';
import { WidgetBuilder, type WidgetDraft } from '@/components/bi/widget-builder';
import { AnnotationsPanel } from '@/components/annotations/annotations-panel';

export default function DashboardDetailPage(): ReactElement {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const actor = useBiActor();
  return <DashboardDetail key={JSON.stringify([actor, id])} id={id} />;
}

function DashboardDetail({ id }: { id: string }): ReactElement {
  const { data: dashboard, isLoading, error } = useDashboard(id);
  const addWidget = useAddWidget(id);
  const updateWidget = useUpdateWidget(id);
  const deleteWidget = useDeleteWidget(id);
  const reorder = useReorderWidgets(id);

  const [builderOpen, setBuilderOpen] = useState(false);
  const [editing, setEditing] = useState<BiWidget | null>(null);

  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const canExport = useAuthStore(s => s.hasPermission('analytics:export'));
  const updateDashboard = useUpdateDashboard(id);
  const editable = useAuthStore(s => Boolean(s.userId && dashboard?.ownerId === s.userId && s.hasPermission('analytics:export')));
  const widgets = dashboard?.widgets ?? [];
  const mutations = [updateDashboard, addWidget, updateWidget, deleteWidget, reorder];
  const pending = mutations.some(m => m.isPending);
  const failure = mutations.find(m => m.isError)?.error;

  async function handleSave(draft: WidgetDraft) {
    if (!editable || pending) return;
    if (editing) {
      await updateWidget.mutateAsync({ widgetId: editing.id, patch: { ...draft, updatedAt: editing.updatedAt } });
    } else {
      await addWidget.mutateAsync({ ...draft, sortOrder: (widgets.at(-1)?.sortOrder ?? -1) + 1 });
    }
    setBuilderOpen(false);
    setEditing(null);
  }

  function move(index: number, dir: -1 | 1) {
    const next = [...widgets];
    const target = index + dir;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    reorder.mutate(next);
  }

  return (
    <div className="space-y-6">
      <Link
        href="/analytics/dashboards"
        className="inline-flex items-center gap-1 text-sm font-semibold text-on-surface-variant hover:text-on-surface"
      >
        <ArrowLeft className="h-4 w-4" /> All dashboards
      </Link>

      {isLoading ? (
        <div className="rounded-xl border border-outline-variant bg-surface p-10 text-center text-sm text-on-surface-variant">
          Loading dashboard…
        </div>
      ) : error || !dashboard ? (
        <div className="rounded-xl border border-error/30 bg-error-container p-8 text-sm text-error">
          Dashboard not available. {error ? (error as Error).message : ''}
        </div>
      ) : (
        <>
          <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-2xl font-semibold text-on-surface">{dashboard.name}</h1>
                {dashboard.shared && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-success-container px-2 py-0.5 text-xs font-semibold text-success">
                    <Share2 className="h-3 w-3" /> Shared
                  </span>
                )}
              </div>
              {dashboard.description && (
                <p className="text-sm text-on-surface-variant">{dashboard.description}</p>
              )}
            </div>
            {editable && <div className="flex flex-wrap gap-2">
            <button
              disabled={pending}
              className="rounded-lg border border-outline-variant px-3 py-2 text-sm"
              onClick={() => updateDashboard.mutate({ shared: !dashboard.shared })}
            >
              {dashboard.shared ? 'Make private' : 'Share with workspace'}
            </button>
            <button
              disabled={pending}
              onClick={() => {
                setEditing(null);
                setBuilderOpen(true);
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary"
            >
              <Plus className="h-4 w-4" />
              Add widget
            </button>
            </div>}
          </header>
          {failure && <p role="alert" className="text-sm text-error">{failure.message}</p>}

          {canExport && (
            <section className="flex flex-wrap items-center gap-3 text-sm">
              <button disabled={!widgets.length || exporting || pending}
                className="rounded-lg border border-outline-variant px-3 py-2 disabled:opacity-50"
                onClick={async () => {
                  setExporting(true);
                  setExportError('');
                  try {
                    await downloadReportExport(id, 'xlsx', dashboard.name, 'dashboards');
                  } catch (err) {
                    setExportError((err as Error).message);
                  } finally {
                    setExporting(false);
                  }
                }}>{exporting ? 'Preparing workbook…' : 'Export current data (.xlsx)'}</button>
              {editable && <>
                <label>Scheduled checks
                  <select className="ms-2 rounded-lg border border-outline-variant bg-surface p-2"
                    value={dashboard.scheduleCron ?? ''} disabled={pending || (!widgets.length && !dashboard.scheduleCron)}
                    onChange={event => updateDashboard.mutate({ scheduleCron: event.target.value || null })}>
                    <option value="">Off</option>
                    <option value="0 8 * * *" disabled={!widgets.length}>Daily at 08:00 server time</option>
                    <option value="0 8 * * 1" disabled={!widgets.length}>Monday at 08:00 server time</option>
                  </select>
                </label>
                {dashboard.nextRunAt && <span>Next check {new Date(dashboard.nextRunAt).toLocaleString()}</span>}
                {dashboard.lastRunAt && <span role="status">
                  Last check {new Date(dashboard.lastRunAt).toLocaleString()} · {dashboard.lastRunError ??
                    `${dashboard.lastRunWidgets} widgets ran successfully`}
                </span>}
              </>}
              {exportError && <span role="alert" className="text-error">{exportError}</span>}
            </section>
          )}

          {widgets.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-outline-variant bg-surface p-12 text-center">
              <h3 className="text-lg font-bold text-on-surface">No widgets yet</h3>
              {editable && <>
              <p className="mt-1 max-w-sm text-sm text-on-surface-variant">
                Add your first widget — choose a dataset, measures, dimensions and a chart type.
              </p>
              <button
                onClick={() => {
                  setEditing(null);
                  setBuilderOpen(true);
                }}
                className="mt-5 inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary"
              >
                <Plus className="h-4 w-4" />
                Add widget
              </button>
              </>}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {widgets.map((widget, index) => (
                <WidgetCard
                  key={widget.id}
                  widget={widget}
                  editable={editable && !pending}
                  onResize={() => {
                    const position = typeof widget.position === 'object' ? widget.position : {};
                    updateWidget.mutate({
                      widgetId: widget.id,
                      patch: { updatedAt: widget.updatedAt, position: { ...position, w: position.w === 12 ? 6 : 12 } },
                    });
                  }}
                  isFirst={index === 0}
                  isLast={index === widgets.length - 1}
                  onMoveLeft={() => move(index, -1)}
                  onMoveRight={() => move(index, 1)}
                  onEdit={() => {
                    setEditing(widget);
                    setBuilderOpen(true);
                  }}
                  onDelete={() => {
                    if (confirm(`Delete widget "${widget.title}"?`)) deleteWidget.mutate(widget.id);
                  }}
                />
              ))}
            </div>
          )}

          <div className="mt-2">
            <h2 className="mb-2 text-sm font-semibold text-on-surface-variant">Discussion &amp; linked data</h2>
            <AnnotationsPanel targetType="dashboard" targetId={id} targetLabel="this dashboard" />
          </div>
        </>
      )}

      {builderOpen && editable && !error && (
        <WidgetBuilder
          initial={
            editing
              ? { title: editing.title, chartType: editing.chartType, spec: editing.spec }
              : undefined
          }
          saving={addWidget.isPending || updateWidget.isPending}
          onCancel={() => {
            addWidget.reset();
            updateWidget.reset();
            setBuilderOpen(false);
            setEditing(null);
          }}
          saveError={addWidget.error?.message ?? updateWidget.error?.message}
          onSave={draft => void handleSave(draft).catch(() => {
            // The mutation error is shown inside the editor. Keep the draft.
          })}
        />
      )}
    </div>
  );
}
