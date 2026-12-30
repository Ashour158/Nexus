'use client';

import { type ReactElement, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Pencil, Trash2, Maximize2, Minimize2 } from 'lucide-react';
import type { BiWidget, DrillDownSpec } from '@/lib/bi-types';
import { runQuery, useBiActor } from '@/hooks/use-bi';
import { WidgetChart } from './widget-chart';
import { DrilldownDrawer } from './drilldown-drawer';

export function WidgetCard({
  widget,
  editable,
  onResize,
  onEdit,
  onDelete,
  onMoveLeft,
  onMoveRight,
  isFirst,
  isLast,
}: {
  widget: BiWidget;
  editable: boolean;
  onResize?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onMoveLeft?: () => void;
  onMoveRight?: () => void;
  isFirst?: boolean;
  isLast?: boolean;
}): ReactElement {
  const actor = useBiActor();
  const wide = typeof widget.position === 'object' && widget.position?.w === 12;
  const { data, isLoading, error } = useQuery({
    queryKey: ['bi', 'widget-run', actor, widget.id, widget.spec],
    queryFn: () => runQuery(widget.spec),
    retry: false,
  });

  const [drill, setDrill] = useState<DrillDownSpec | null>(null);

  // Click a chart point → the individual rows behind it. The first dimension
  // is what the chart is grouped by; its original field reference (which may
  // be a dotted joined field) and time grain define the drill coordinate.
  function handlePointClick({ value }: { dimKey: string; value: unknown }) {
    const dim = widget.spec.dimensions?.[0];
    if (!dim) return;
    setDrill({
      dataset: widget.spec.dataset,
      perRecord: widget.spec.perRecord,
      nativeCurrency: widget.spec.nativeCurrency,
      joins: widget.spec.joins,
      filters: widget.spec.filters,
      at: [{ field: dim.field, ...(dim.timeGrain ? { timeGrain: dim.timeGrain } : {}), value }],
      limit: 100,
    });
  }

  return (
    <div className={`flex min-w-0 flex-col rounded-xl border border-outline-variant bg-surface p-4 shadow-sm ${wide ? 'lg:col-span-2' : ''}`}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-on-surface">{widget.title}</h3>
          <p className="text-[11px] uppercase tracking-wider text-on-surface-variant">
            {widget.spec.dataset} · {widget.chartType} · {widget.spec.perRecord ? (widget.spec.dataset === 'deals' ? 'Open deals only' : 'Current records') : 'Event history'}
            {data?.baseCurrency && <span> · {data.baseCurrency}</span>}
          </p>
        </div>
        {editable && (
          <div className="flex items-center gap-0.5">
            <IconBtn title="Move left" disabled={isFirst} onClick={onMoveLeft}>
              <ChevronLeft className="h-4 w-4" />
            </IconBtn>
            <IconBtn title="Move right" disabled={isLast} onClick={onMoveRight}>
              <ChevronRight className="h-4 w-4" />
            </IconBtn>
            <IconBtn title={wide ? 'Half width' : 'Full width'} onClick={onResize}>
              {wide ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </IconBtn>
            <IconBtn title="Edit" onClick={onEdit}>
              <Pencil className="h-3.5 w-3.5" />
            </IconBtn>
            <IconBtn title="Delete" danger onClick={onDelete}>
              <Trash2 className="h-3.5 w-3.5" />
            </IconBtn>
          </div>
        )}
      </div>

      <div className="flex-1">
        {isLoading ? (
          <div className="flex h-[240px] items-center justify-center text-sm text-on-surface-variant">
            Loading…
          </div>
        ) : error ? (
          <div className="flex h-[240px] items-center justify-center text-center text-sm text-error">
            {(error as Error).message || 'Failed to run widget'}
          </div>
        ) : data ? (
          <WidgetChart
            chartType={widget.chartType}
            result={data}
            height={240}
            measures={widget.spec?.measures}
            onPointClick={widget.spec.dimensions?.length ? handlePointClick : undefined}
          />
        ) : null}
      </div>

      {drill && (
        <DrilldownDrawer title={widget.title} spec={drill} onClose={() => setDrill(null)} />
      )}
    </div>
  );
}

function IconBtn({
  children,
  title,
  onClick,
  disabled,
  danger,
}: {
  children: React.ReactNode;
  title: string;
  onClick?: () => void;
  disabled?: boolean;
  danger?: boolean;
}): ReactElement {
  return (
    <button
      aria-label={title}
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={`rounded-md p-1.5 text-on-surface-variant transition disabled:opacity-30 ${
        danger ? 'hover:bg-error-container hover:text-error' : 'hover:bg-surface-container-high hover:text-on-surface'
      }`}
    >
      {children}
    </button>
  );
}
