'use client';

import Link from 'next/link';
import { useAuthStore } from '@/stores/auth.store';
import { currencies, withSaved } from '@/lib/profile-options';
import { useMemo, useState } from 'react';
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  useArchivePipeline,
  useCreatePipeline,
  useSaveStages,
  usePipelines,
  useStages,
  useUpdatePipeline,
  useDeleteStage,
} from '@/hooks/use-pipelines';

type DraftStage = {
  id: string;
  name: string;
  order: number;
  probability: number;
  rottenDays: number;
  isNew?: boolean;
  isWon?: boolean;
  isLost?: boolean;
};

export default function SettingsPipelinesPage(): JSX.Element {
  const canManage = useAuthStore(s => Boolean(s.roles?.includes('SUPER_ADMIN') && s.hasPermission('settings:update')));
  const pipelinesQuery = usePipelines();
  const pipelines = pipelinesQuery.data ?? [];
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const selectedPipelineId = expandedId ?? pipelines[0]?.id ?? null;
  const stagesQuery = useStages(selectedPipelineId);

  const createPipeline = useCreatePipeline();
  const updatePipeline = useUpdatePipeline();
  const archivePipeline = useArchivePipeline();
  const saveStages = useSaveStages();
  const [stageError,setStageError] = useState('');
  const deleteStage = useDeleteStage();

  const [newPipelineName, setNewPipelineName] = useState('');
  const [newPipelineCurrency, setNewPipelineCurrency] = useState('USD');
  const [draftStages, setDraftStages] = useState<DraftStage[]>([]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const activeStages = useMemo(() => {
    if (draftStages.length > 0) return draftStages;
    return (stagesQuery.data ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      order: s.order,
      probability: s.probability,
      rottenDays: s.rottenDays,
      isNew: false,
      isWon: s.isWon, isLost: s.isLost,
    }));
  }, [draftStages, stagesQuery.data]);

  async function onSaveChanges() {
    if (!selectedPipelineId) return;
    const sorted = [...activeStages].sort((a, b) => a.order - b.order);
    const names = sorted.map(stage => stage.name.trim().toLowerCase());
    if (!names.length || names.some(name => !name) || new Set(names).size !== names.length) {
      setStageError('Nothing saved. Give every stage a unique, non-empty name.');
      return;
    }
    setStageError('');
    try {
      await saveStages.mutateAsync({pipelineId:selectedPipelineId, stages:sorted.map(stage => ({
        id: stage.isNew ? undefined : stage.id, name: stage.name.trim(),
        probability: stage.probability, rottenDays:stage.rottenDays,
        isWon:!!stage.isWon,isLost:!!stage.isLost,
      }))});
      setDraftStages([]);
    } catch (error) {
      setStageError(error instanceof Error ? error.message : 'Could not save stages. Check the stage names.');
    }
  }

  if (!canManage) {
    return (
      <div className="space-y-4 p-6">
        <h1 className="text-2xl font-semibold">Sales pipelines</h1>
        <p>Only a workspace super administrator can change pipelines and stages.</p>
        {pipelinesQuery.isLoading && <Skeleton className="h-36 rounded-md" />}
        {pipelinesQuery.isError && <p role="alert">Unable to load pipelines.</p>}
        {pipelines.map(pipeline => (
          <section key={pipeline.id} className="rounded-lg border border-outline-variant p-4">
            <button type="button" aria-expanded={selectedPipelineId === pipeline.id}
              onClick={() => {setDraftStages([]);setExpandedId(pipeline.id);}} className="font-semibold text-primary">
              {pipeline.name} · {pipeline.currency}
            </button>
            {selectedPipelineId === pipeline.id && (
              <ol className="mt-2 list-inside list-decimal">
                {activeStages.map(stage => <li key={stage.id}>{stage.name} · {stage.probability}%</li>)}
              </ol>
            )}
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-4 px-6 py-6">
      <header>
        <Link href="/settings/company" className="text-sm text-primary underline">Company settings</Link>
        <h1 className="text-2xl font-semibold text-on-surface">Pipeline Settings</h1>
        <p className="text-sm text-on-surface-variant">Configure pipelines and stage progression.</p>
      </header>

      <section className="rounded-lg border border-outline-variant bg-surface p-4">
        <h2 className="text-sm font-semibold text-on-surface">New Pipeline</h2>
        <div className="mt-3 grid gap-3 md:grid-cols-[1fr_140px_auto]">
          <Input
            placeholder="Pipeline name"
            value={newPipelineName}
            onChange={(e) => setNewPipelineName(e.target.value)}
          />
          <select aria-label="Pipeline currency" className="rounded-md border border-outline-variant bg-surface px-2"
            value={newPipelineCurrency} onChange={e => setNewPipelineCurrency(e.target.value)}>
            {withSaved(currencies, newPipelineCurrency).map(({ value }) => <option key={value}>{value}</option>)}
          </select>
          <Button
            type="button"
            onClick={async () => {
              if (!newPipelineName.trim()) return;
              await createPipeline.mutateAsync({
                name: newPipelineName.trim(),
                currency: newPipelineCurrency.trim() || 'USD',
              });
              setNewPipelineName('');
            }}
            isLoading={createPipeline.isPending}
          >
            + New Pipeline
          </Button>
        </div>
      </section>

      <section className="space-y-3">
        {pipelinesQuery.isLoading ? (
          <Skeleton className="h-36 rounded-md" />
        ) : (
          pipelines.map((pipeline) => (
            <div key={pipeline.id} className="rounded-lg border border-outline-variant bg-surface">
              <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div>
                  <h3 className="text-base font-semibold text-on-surface">{pipeline.name}</h3>
                  <p className="text-xs text-on-surface-variant">
                    Currency {pipeline.currency} • {pipeline.isDefault ? 'Default pipeline' : 'Non-default'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {pipeline.isDefault ? (
                    <span className="rounded-full bg-success-container px-2 py-0.5 text-xs font-semibold text-on-success-container">
                      Default
                    </span>
                  ) : null}
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => { setStageError(''); setDraftStages([]); setExpandedId((v) => (v === pipeline.id ? null : pipeline.id)); }}
                  >
                    {expandedId === pipeline.id ? 'Hide stages' : 'Edit stages'}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      updatePipeline.mutate({
                        id: pipeline.id,
                        data: { isDefault: !pipeline.isDefault },
                      })
                    }
                  >
                    {pipeline.isDefault ? 'Unset default' : 'Set default'}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={() => archivePipeline.mutate(pipeline.id)}
                  >
                    Archive
                  </Button>
                </div>
              </div>

              {expandedId === pipeline.id ? (
                <div className="border-t border-outline-variant p-4">
                  {pipeline.type === 'regulated' || pipeline.name === 'Regulated sales pipeline'
                    ? <p className="mb-3 text-sm">Enforced review · An independent manager must approve each deal revision before it can be won.</p>
                    : (!pipeline.type || pipeline.type === 'sales') && (
                      <details className="mb-3 rounded border p-3 text-sm">
                        <summary className="cursor-pointer font-medium">Require compliance approval</summary>
                        <form className="mt-3 space-y-2" onSubmit={event => {
                          event.preventDefault();
                          updatePipeline.mutate({id:pipeline.id,data:{type:'regulated'}});
                        }}>
                          <label className="block">
                            <input type="checkbox" required /> Permanently require independent approval and evidence before closing any current or future deal in {pipeline.name}. Deals cannot leave this pipeline.
                          </label>
                          <Button type="submit" disabled={updatePipeline.isPending}>Enable regulated review</Button>
                          {updatePipeline.isError && <p role="alert">Review setup failed. Refresh the pipeline and try again.</p>}
                        </form>
                      </details>
                    )}
                  {!stagesQuery.isLoading && (!activeStages.some(s=>s.isWon) || !activeStages.some(s=>s.isLost)) &&
                    <div className="mb-3 rounded border p-3 text-sm" role="status">
                      This pipeline needs a Won and a Lost outcome. Mark existing stages below or add the missing outcomes, then save.
                      <button type="button" className="ml-2 underline" onClick={()=>{
                        const next:DraftStage[]=[...activeStages];
                        for(const won of [true,false]) {
                          if(next.some(s=>won?s.isWon:s.isLost)) continue;
                          next.push({id:'new-terminal-'+String(won),isNew:true,name:won?'Closed Won':'Closed Lost',
                            probability:won?100:0,order:next.length+1,rottenDays:30,isWon:won,isLost:!won});
                        }
                        setDraftStages(next);
                      }}>Add missing outcomes</button>
                    </div>}
                  <div className="mb-3 flex items-center justify-between">
                    <h4 className="text-sm font-semibold text-on-surface">Stages</h4>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                          const nextOrder = activeStages.length + 1;
                          setDraftStages((prev) => [
                            ...(prev.length > 0 ? prev : activeStages),
                            {
                              id: `new-${Date.now()}-${nextOrder}`,
                              name: 'New stage',
                              order: nextOrder,
                              probability: 10,
                              rottenDays: 14,
                              isNew: true,
                            },
                          ]);
                        }}
                      >
                        + Add Stage
                      </Button>
                      <Button type="button" disabled={saveStages.isPending || stagesQuery.isLoading} onClick={onSaveChanges}>
                        Save Changes
                      </Button>
                    </div>
                  </div>

                  {stageError && <p role="alert" className="text-sm text-error">{stageError}</p>}
                  {stagesQuery.isLoading ? (
                    <Skeleton className="h-40 rounded-md" />
                  ) : (
                    <DndContext
                      sensors={sensors}
                      collisionDetection={closestCenter}
                      onDragEnd={(event) => {
                        const { active, over } = event;
                        if (!over || active.id === over.id) return;
                        const current = activeStages;
                        const oldIndex = current.findIndex((s) => s.id === active.id);
                        const newIndex = current.findIndex((s) => s.id === over.id);
                        if (oldIndex < 0 || newIndex < 0) return;
                        const moved = arrayMove(current, oldIndex, newIndex).map((s, idx) => ({
                          ...s,
                          order: idx + 1,
                        }));
                        setDraftStages(moved);
                      }}
                    >
                      <SortableContext items={activeStages.map((s) => s.id)} strategy={verticalListSortingStrategy}>
                        <div className="space-y-2">
                          {activeStages.map((stage) => (
                            <SortableStageRow
                              key={stage.id}
                              stage={stage}
                              onChange={(patch) =>
                                setDraftStages((prev) =>
                                  (prev.length > 0 ? prev : activeStages).map((s) =>
                                    s.id === stage.id ? { ...s, ...patch } : s
                                  )
                                )
                              }
                              onDelete={async () => {
                                if (stage.isNew) {
                                  setDraftStages((prev) => prev.filter((s) => s.id !== stage.id));
                                  return;
                                }
                                if (!selectedPipelineId) return;
                                try {
                                  await deleteStage.mutateAsync({pipelineId:selectedPipelineId,stageId:stage.id});
                                  setDraftStages(prev => prev.filter(s => s.id !== stage.id));
                                  setStageError('');
                                } catch (error) {
                                  setStageError(error instanceof Error ? error.message : 'Could not remove this stage.');
                                }
                              }}
                            />
                          ))}
                        </div>
                      </SortableContext>
                    </DndContext>
                  )}
                </div>
              ) : null}
            </div>
          ))
        )}
      </section>
    </div>
  );
}

function SortableStageRow({
  stage,
  onChange,
  onDelete,
}: {
  stage: DraftStage;
  onChange: (patch: Partial<DraftStage>) => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({
    id: stage.id,
  });
  const style = { transform: CSS.Transform.toString(transform), transition };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="grid gap-2 rounded-md border border-outline-variant p-3 md:grid-cols-[28px_1fr_120px_140px_auto]"
    >
      <button
        type="button"
        className="cursor-grab rounded border border-outline-variant text-xs text-on-surface-variant active:cursor-grabbing"
        {...attributes}
        {...listeners}
        aria-label="Reorder stage"
      >
        ::
      </button>
      <div>
        <Input value={stage.name} onChange={(e) => onChange({ name: e.target.value })} />
        <select className="mt-1 rounded border px-2 text-sm" aria-label={'Outcome for '+stage.name}
          value={stage.isWon?'won':stage.isLost?'lost':'open'} onChange={e=>onChange({
            isWon:e.target.value==='won',isLost:e.target.value==='lost',
            probability:e.target.value==='won'?100:e.target.value==='lost'?0:stage.probability,
            rottenDays:e.target.value==='open'?Math.max(1,stage.rottenDays):stage.rottenDays,
          })}>
          <option value="open">Open</option><option value="won">Won</option><option value="lost">Lost</option>
        </select>
      </div>
      <div>
        <label className="mb-1 block text-xs text-on-surface-variant">Probability</label>
        <input
          type="range"
          min={0}
          max={100}
          value={stage.probability}
          onChange={(e) => onChange({ probability: Number(e.target.value) })}
          className="w-full accent-brand-600"
        />
        <div className="text-end text-xs text-on-surface-variant">{stage.probability}%</div>
      </div>
      <div>
        <label className="mb-1 block text-xs text-on-surface-variant">Rotten days</label>
        <Input
          type="number"
          min={stage.isWon || stage.isLost ? 0 : 1}
          value={stage.rottenDays}
          onChange={(e) => onChange({ rottenDays: Math.max(stage.isWon || stage.isLost ? 0 : 1, Number(e.target.value) || 0) })}
        />
      </div>
      <div className="flex items-end justify-end">
        <Button type="button" variant="destructive" onClick={onDelete}>
          Delete
        </Button>
      </div>
    </div>
  );
}
