'use client';

import { useCallback, useMemo, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCorners,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import type { Deal, Stage } from '@nexus/shared-types';
import { useLossReason } from './loss-reason';
import { useMoveDeal, usePipelineDeals } from '@/hooks/use-deals';
import { cn } from '@/lib/cn';
import { dealTotals } from './deal-totals';
import { formatCount } from '@/lib/format';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuthStore } from '@/stores/auth.store';
import { DealCard } from './deal-card';
import { useDealContext } from './use-deal-context';
import { PipelineColumn } from './pipeline-column';

// ─── Props ──────────────────────────────────────────────────────────────────

export interface PipelineBoardProps {
  /** The pipeline being rendered. Used as the React-Query cache key. */
  pipelineId: string;
  /** Ordered list of stages belonging to `pipelineId` (smallest `order` first). */
  stages: Stage[];
  search?: string;
  ownerId?: string;
  stageId?: string;
  renewalsOnly?: boolean;
  contractEndBefore?: string;
  /** Optional click handler for opening the deal detail drawer. */
  onDealClick?: (deal: Deal) => void;
  /** Extra className to merge onto the root container. */
  className?: string;
}

// ─── Component ──────────────────────────────────────────────────────────────

/**
 * Kanban pipeline board (Section 53.1) — the main deal management surface.
 *
 * Responsibilities:
 * - Fetch deals for the current pipeline via {@link usePipelineDeals}.
 * - Render one {@link PipelineColumn} per stage, each as a droppable zone
 *   with an aggregate header (count + total value).
 * - Wire drag-and-drop to {@link useMoveDeal} which applies an optimistic
 *   cache update for instant feedback and rolls back on failure.
 * - Present a skeleton loading state and a full empty state when the pipeline
 *   has no deals at all.
 */
export function PipelineBoard({
  pipelineId,
  stages,
  search = '',
  ownerId,
  stageId,
  renewalsOnly,
  contractEndBefore,
  onDealClick,
  className,
}: PipelineBoardProps): JSX.Element {
  const query = usePipelineDeals(pipelineId);
  const moveDeal = useMoveDeal();
  const lossPrompt = useLossReason();
  const canMoveDeals = useAuthStore((s) => s.hasPermission('deals:update'));

  const [activeDeal, setActiveDeal] = useState<Deal | null>(null);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  );

  const deals = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (query.data?.data ?? []).filter((deal) =>
      (!ownerId || deal.ownerId === ownerId) &&
      (!stageId || deal.stageId === stageId) &&
      (!renewalsOnly || deal.isRenewal) &&
      (!contractEndBefore || (deal.contractEndDate && deal.contractEndDate <= contractEndBefore)) &&
      (!needle || deal.name.toLowerCase().includes(needle) || deal.code?.toLowerCase().includes(needle))
    );
  }, [query.data, search, ownerId, stageId, renewalsOnly, contractEndBefore]);

  /** Stages in their canonical order, with deals bucketed per stage. */
  const { scheduled, accounts } = useDealContext(deals);
  const columns = useMemo(() => {
    const byStage = new Map<string, Deal[]>();
    for (const stage of stages) byStage.set(stage.id, []);
    for (const deal of deals) {
      const bucket = byStage.get(deal.stageId);
      if (bucket) bucket.push(deal);
    }
    return [...stages]
      .sort((a, b) => a.order - b.order)
      .map((stage) => ({
        stage,
        deals: byStage.get(stage.id) ?? [],
      }));
  }, [stages, deals]);

  /** Board-wide totals for the status strip above the columns. */
  const totalCount = deals.length;
  const total = useMemo(() => dealTotals(deals), [deals]);

  // ── Drag handlers ────────────────────────────────────────────────────────

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      if (!canMoveDeals) return;
      const deal = deals.find((d) => d.id === event.active.id);
      setActiveDeal(deal ?? null);
    },
    [deals, canMoveDeals]
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      setActiveDeal(null);

      if (!canMoveDeals) return;
      if (!over) return;

      const deal = deals.find((d) => d.id === active.id);
      if (!deal) return;

      const overData = over.data.current as { stageId?: string } | undefined;
      const targetStageId = overData?.stageId ?? String(over.id);

      if (targetStageId && deal.stageId !== targetStageId) {
        const target = stages.find(stage => stage.id === targetStageId);
        if (target) lossPrompt.request(target, 1, loss => moveDeal.mutate({ id: deal.id, stageId: targetStageId, loss }), deal.status, deal.id);
      }
    },
    [deals, moveDeal, canMoveDeals, stages, lossPrompt]
  );

  const handleDragCancel = useCallback(() => {
    setActiveDeal(null);
  }, []);

  // ── Render branches ──────────────────────────────────────────────────────

  if (query.isLoading) {
    return (
      <BoardLoadingSkeleton stages={stages} className={className} />
    );
  }

  if (query.isError) {
    return (
      <div
        data-testid="pipeline-board-error"
        className={cn(
          'flex h-full items-center justify-center rounded-lg border border-destructive/40 bg-destructive/5 p-8 text-sm text-destructive',
          className
        )}
      >
        <div className="max-w-sm text-center">
          <p className="mb-1 font-semibold">Could not load pipeline</p>
          <p className="text-destructive/80">
            {query.error instanceof Error
              ? query.error.message
              : 'Please try again.'}
          </p>
        </div>
      </div>
    );
  }

  if (totalCount === 0 && query.data?.data.length) {
    return <p role="status" className="surface-card p-6 text-center text-on-surface-variant">No loaded deals match these filters.</p>;
  }

  if (stages.length === 0 || totalCount === 0) {
    return (
      <BoardEmptyState
        stages={stages}
        pipelineId={pipelineId}
        className={className}
      />
    );
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      {lossPrompt.dialog}
      <div
        data-testid="pipeline-board"
        data-pipeline-id={pipelineId}
        className={cn('flex h-full flex-col', className)}
      >
        <header className="mb-1 flex flex-wrap items-center justify-between gap-2 px-1 text-sm">
          <div className="font-semibold text-foreground">
            {formatCount(totalCount, totalCount === 1 ? 'deal' : 'deals')}
          </div>
          <div className="tabular-nums text-muted-foreground">
            {query.data?.total && query.data.total > totalCount ? 'Loaded total ' : 'Total '}
            <span className="font-semibold text-foreground">
              {total}
            </span>
          </div>
        </header>

        <div role="region" aria-label="Pipeline stages" tabIndex={0} className="flex w-full min-w-0 max-w-full items-stretch gap-3 overflow-x-auto pb-4" style={{ direction: 'inherit' }}>
          {columns.map(({ stage, deals: columnDeals }) => (
            <PipelineColumn
              key={stage.id}
              stage={stage}
              deals={columnDeals}
              scheduled={scheduled}
              accounts={accounts}
              dragDisabled={!canMoveDeals}
              onDealClick={onDealClick}
            />
          ))}
        </div>
      </div>

      <DragOverlay>
        {canMoveDeals && activeDeal ? (
          <DealCard deal={activeDeal} isDragging />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

// ─── Sub-states ─────────────────────────────────────────────────────────────

function BoardLoadingSkeleton({
  stages,
  className,
}: {
  stages: Stage[];
  className?: string;
}): JSX.Element {
  const columnCount = Math.max(stages.length, 4);
  return (
    <div
      data-testid="pipeline-board-loading"
      className={cn('flex h-full flex-col', className)}
    >
      <div className="mb-3 flex items-center justify-between px-1">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-4 w-32" />
      </div>
      <div role="region" aria-label="Pipeline stages" tabIndex={0} className="flex w-full min-w-0 max-w-full items-stretch gap-3 overflow-x-auto pb-4" style={{ direction: 'inherit' }}>
        {Array.from({ length: columnCount }).map((_, colIdx) => (
          <div
            key={colIdx}
            className="flex h-full w-[250px] shrink-0 flex-col rounded-xl border border-outline-variant bg-surface-container-low"
          >
            <div className="border-b border-outline-variant px-3 py-2.5">
              <Skeleton className="mb-2 h-3 w-24" />
              <Skeleton className="h-3 w-16" />
            </div>
            <div className="flex-1 space-y-2 p-2">
              {Array.from({ length: 3 }).map((__, rowIdx) => (
                <div
                  key={rowIdx}
                  className="rounded-lg border border-outline-variant bg-surface p-3"
                >
                  <Skeleton className="mb-2 h-3 w-3/4" />
                  <Skeleton className="mb-2 h-4 w-1/2" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function BoardEmptyState({
  stages,
  pipelineId,
  className,
}: {
  stages: Stage[];
  pipelineId: string;
  className?: string;
}): JSX.Element {
  return (
    <div
      data-testid="pipeline-board-empty"
      data-pipeline-id={pipelineId}
      className={cn(
        'flex h-full flex-col items-center justify-center rounded-xl border border-dashed border-outline-variant bg-surface-container-low p-10 text-center',
        className
      )}
    >
      <div className="mb-2 text-lg font-semibold text-foreground">
        No deals in this pipeline yet
      </div>
      <p className="max-w-sm text-sm text-muted-foreground">
        {stages.length === 0
          ? 'Add stages to this pipeline, then create your first deal.'
          : 'Create your first deal to start tracking it through the pipeline.'}
      </p>
    </div>
  );
}
