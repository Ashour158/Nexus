'use client';

import { type ReactElement, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, Plus, Share2 } from 'lucide-react';
import {
  useAddWidget,
  useDashboard,
  useDeleteWidget,
  useReorderWidgets,
  useUpdateWidget,
} from '@/hooks/use-bi';
import type { BiWidget } from '@/lib/bi-types';
import { WidgetCard } from '@/components/bi/widget-card';
import { WidgetBuilder, type WidgetDraft } from '@/components/bi/widget-builder';
import { AnnotationsPanel } from '@/components/annotations/annotations-panel';

export default function DashboardDetailPage(): ReactElement {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const { data: dashboard, isLoading, error } = useDashboard(id);
  const addWidget = useAddWidget(id);
  const updateWidget = useUpdateWidget(id);
  const deleteWidget = useDeleteWidget(id);
  const reorder = useReorderWidgets(id);

  const [builderOpen, setBuilderOpen] = useState(false);
  const [editing, setEditing] = useState<BiWidget | null>(null);

  const widgets = [...(dashboard?.widgets ?? [])].sort((a, b) => a.position - b.position);

  async function handleSave(draft: WidgetDraft) {
    if (editing) {
      await updateWidget.mutateAsync({ widgetId: editing.id, patch: draft });
    } else {
      await addWidget.mutateAsync(draft);
    }
    setBuilderOpen(false);
    setEditing(null);
  }

  function move(index: number, dir: -1 | 1) {
    const next = [...widgets];
    const target = index + dir;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    reorder.mutate(next.map((w) => w.id));
  }

  return (
    <main className="space-y-6">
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
            <button
              onClick={() => {
                setEditing(null);
                setBuilderOpen(true);
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary"
            >
              <Plus className="h-4 w-4" />
              Add widget
            </button>
          </header>

          {widgets.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-outline-variant bg-surface p-12 text-center">
              <h3 className="text-lg font-bold text-on-surface">No widgets yet</h3>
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
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {widgets.map((widget, index) => (
                <WidgetCard
                  key={widget.id}
                  widget={widget}
                  editable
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

      {builderOpen && (
        <WidgetBuilder
          initial={
            editing
              ? { title: editing.title, chartType: editing.chartType, spec: editing.spec }
              : undefined
          }
          saving={addWidget.isPending || updateWidget.isPending}
          onCancel={() => {
            setBuilderOpen(false);
            setEditing(null);
          }}
          onSave={handleSave}
        />
      )}
    </main>
  );
}
