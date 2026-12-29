'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { useAuthStore } from '@/stores/auth.store';


import { useUsers } from '@/hooks/use-users';
import { memberLabel } from '@/lib/member-label';
import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, ArrowUp, ArrowDown, Plus, Trash2, Play, Archive, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { notify } from '@/lib/toast';
import { cn } from '@/lib/cn';
import {
  useJourney,
  useUpdateJourney,
  useActivateJourney,
  useArchiveJourney,
  useJourneyEnrollments,
  useEnrollInJourney,
  JOURNEY_STEP_TYPES,
  type Journey,
  type JourneyStep,
  type JourneyStepType,
} from '@/hooks/use-command-center';

const STEP_HINTS: Record<JourneyStepType, string> = {
  WAIT: 'Pause the journey for a duration',
  ACTION: 'Run an internal action / webhook',
  EMAIL: 'Send an email',
  CONDITION: 'Branch on a field condition',
  BRANCH: 'First matching rule wins. Use Exit to end each path.',
  GOAL: 'Mark a conversion goal',
  EXIT: 'End the journey',
};

function genId() {
  return `step_${Math.random().toString(36).slice(2, 8)}`;
}

export default function JourneyEditorPage() {
  return <ModuleGate path="/command-center"><JourneyEditorPageContent /></ModuleGate>;
}

function JourneyEditorPageContent() {
  const params = useParams<{ journeyId: string }>();
  const journeyId = params.journeyId;

  const canEdit = useAuthStore(s=>s.hasPermission('workflows:update'));
  const canEnroll = useAuthStore(s=>s.hasPermission('workflows:execute'));
  const { data: journey, isLoading, isError, error } = useJourney(journeyId);
  const updateJourney = useUpdateJourney(journeyId);
  const activate = useActivateJourney();
  const archive = useArchiveJourney();
  const { data: enrollments, isError: enrollmentError, error: enrollmentFailure } = useJourneyEnrollments(journeyId);
  const enroll = useEnrollInJourney(journeyId);

  const [draft, setDraft] = useState<Journey | null>(null);
  const [entityId, setEntityId] = useState('');

  useEffect(() => {
    if (journey) setDraft(journey);
  }, [journey]);

  if (accessDenied(error)) return <PermissionDenied />;
  if (isError) return <p role="alert">Unable to load this journey safely. Reload to try again.</p>;
  if (isLoading || !draft) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-4 h-64" />
      </div>
    );
  }

  const setEntryEvent = (event: string) =>
    setDraft({ ...draft, entryTrigger: { ...draft.entryTrigger, event } });

  const addStep = () =>
    setDraft({
      ...draft,
      steps: [...draft.steps, { id: genId(), type: 'ACTION', config: {}, nextStepId: null }],
    });

  const updateStep = (id: string, patch: Partial<JourneyStep>) =>
    setDraft({ ...draft, steps: draft.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)) });

  const removeStep = (id: string) =>
    setDraft({ ...draft, steps: draft.steps.filter((s) => s.id !== id) });

  const moveStep = (index: number, dir: -1 | 1) => {
    const next = index + dir;
    if (next < 0 || next >= draft.steps.length) return;
    const steps = [...draft.steps];
    [steps[index], steps[next]] = [steps[next], steps[index]];
    setDraft({ ...draft, steps });
  };

  const save = async () => {
    try {
      await updateJourney.mutateAsync({
        name: draft.name,
        description: draft.description ?? undefined,
        entryTrigger: draft.entryTrigger,
        steps: draft.steps.map((step, i) => ({...step,
          nextStepId: step.branches?.length ? step.nextStepId : draft.steps[i + 1]?.id ?? null,
          config: step.type === 'ACTION' ? { ...step.config, entity: draft.entityType } : step.config,
        })),
      });
      notify.success('Journey saved');
      return true;
    } catch (err) {
      notify.error('Could not save journey', err instanceof Error ? err.message : undefined);
    }
  };

  const handleActivate = async () => {
    try {
      if (!await save()) return;
      await activate.mutateAsync(journeyId);
      notify.success('Journey activated');
    } catch (err) {
      notify.error('Could not activate', err instanceof Error ? err.message : undefined);
    }
  };
  const handleArchive = async () => {
    try {
      await archive.mutateAsync(journeyId);
      notify.success('Journey archived');
    } catch (err) {
      notify.error('Could not archive', err instanceof Error ? err.message : undefined);
    }
  };
  const handleEnroll = async () => {
    if (!entityId.trim()) {
      notify.error('Entity ID is required');
      return;
    }
    try {
      await enroll.mutateAsync({ entityId: entityId.trim() });
      notify.success('Enrolled');
      setEntityId('');
    } catch (err) {
      notify.error('Could not enroll', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
      <Link href="/command-center" className="mb-4 inline-flex items-center gap-2 text-sm text-on-surface-variant hover:text-on-surface">
        <ArrowLeft className="h-4 w-4" /> Back to journeys
      </Link>

      <fieldset disabled={!canEdit} className="min-w-0">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex-1">
          <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className="max-w-md text-lg font-semibold" />
          <p className="mt-1 text-xs capitalize text-on-surface-variant">Entity: {draft.entityType} · Status: {draft.status}</p>
        </div>
        {canEdit && <div className="flex items-center gap-2">
          {draft.status !== 'ACTIVE' && <Button variant="secondary" onClick={handleActivate}><Play className="h-4 w-4" /> Activate</Button>}
          {draft.status !== 'ARCHIVED' && <Button variant="secondary" onClick={handleArchive}><Archive className="h-4 w-4" /> Archive</Button>}
          <Button onClick={save} isLoading={updateJourney.isPending}><Save className="h-4 w-4" /> Save</Button>
        </div>}
      </div>

      <datalist id="journey-fields">{['amount','status','industry','country','source','priority','currency','stageId'].map(field=><option key={field} value={field}/>)}</datalist>
      {/* Entry trigger */}
      <section className="mb-6 rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-on-surface-variant">Entry trigger</h2>
        <label className="mb-1 block text-sm font-medium text-on-surface">Event</label>
        <Select aria-label="Entry trigger" value={draft.entryTrigger.event ?? ''} onChange={(e) => setEntryEvent(e.target.value)} className="max-w-sm">
          <option value="">Choose a trigger</option>
          <option value="manual">Manual enrollment</option>
          {draft.entityType === 'contact' && <option value="campaign.enrolled">Marketing campaign enrollment</option>}
          <option value={draft.entityType + '.created'}>Record created</option>
          {draft.entityType === 'deal' && ['deal.won','deal.lost','deal.stage_changed'].map(event => <option key={event}>{event}</option>)}
        </Select>
        <p className="mt-1 text-xs text-on-surface-variant">Records matching this event enter the journey.</p>
      </section>

      {/* Steps */}
      <section className="mb-6">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-on-surface-variant">Steps ({draft.steps.length})</h2>
          <Button variant="secondary" size="sm" onClick={addStep}><Plus className="h-4 w-4" /> Add step</Button>
        </div>
        {draft.steps.length === 0 ? (
          <EmptyState icon="Link2" title="No steps yet" description="Add steps to define the journey flow." cta={{ label: 'Add step', onClick: addStep }} />
        ) : (
          <ol className="space-y-3">
            {draft.steps.map((step, i) => (
              <li key={step.id} className="rounded-xl border border-outline-variant bg-surface p-4">
                <div className="flex items-start gap-3">
                  <div className="flex flex-col items-center pt-1">
                    <span className="mb-1 flex h-6 w-6 items-center justify-center rounded-full bg-surface-container-high text-xs font-semibold text-on-surface-variant">{i + 1}</span>
                    <button type="button" onClick={() => moveStep(i, -1)} disabled={i === 0} className="text-on-surface-variant hover:text-on-surface disabled:opacity-30" aria-label="Move up"><ArrowUp className="h-3.5 w-3.5" /></button>
                    <button type="button" onClick={() => moveStep(i, 1)} disabled={i === draft.steps.length - 1} className="text-on-surface-variant hover:text-on-surface disabled:opacity-30" aria-label="Move down"><ArrowDown className="h-3.5 w-3.5" /></button>
                  </div>
                  <div className="flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Select value={step.type} onChange={(e) => updateStep(step.id, { type: e.target.value as JourneyStepType, config:{}, branches:[], nextStepId:null })} className="w-40">
                        {JOURNEY_STEP_TYPES.map((t) => (
                          <option key={t} value={t}>{t}</option>
                        ))}
                      </Select>
                      <span className="text-xs text-on-surface-variant">{STEP_HINTS[step.type]}</span>
                      <button type="button" onClick={() => removeStep(step.id)} className="ml-auto rounded p-1.5 text-on-surface-variant hover:bg-error-container hover:text-error" aria-label="Remove step"><Trash2 className="h-4 w-4" /></button>
                    </div>
                    {step.type==='BRANCH' || (step.type==='CONDITION' && !!step.branches?.length)
                      ? <BranchEditor step={step} steps={draft.steps} change={branches=>updateStep(step.id,{branches,nextStepId:null})}/>
                      : <StepConfig canEmail={['contact','lead'].includes(draft.entityType)} step={step} onChange={(config) => updateStep(step.id, { config })} />}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      </fieldset>
      {/* Enrollments */}
      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-on-surface-variant">Enrollments</h2>
        {canEnroll && draft.status === 'ACTIVE' && <div className="mb-4 flex flex-wrap items-end gap-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-on-surface-variant">Enroll entity ID</label>
            <Input value={entityId} onChange={(e) => setEntityId(e.target.value)} placeholder="contact_123" className="w-56" />
          </div>
          <Button variant="secondary" size="sm" onClick={handleEnroll} isLoading={enroll.isPending}>Enroll</Button>
        </div>}
        {accessDenied(enrollmentFailure) ? <PermissionDenied /> : enrollmentError ? <p role="alert">Unable to load enrollments. Reload to try again.</p> : !enrollments || enrollments.length === 0 ? (
          <p className="text-sm text-on-surface-variant">No enrollments yet.</p>
        ) : (
          <ul className="divide-y divide-outline-variant text-sm">
            {enrollments.map((e) => (
              <li key={e.id} className="flex items-center justify-between py-2">
                <span className="font-mono text-xs text-on-surface">{e.entityType}:{e.entityId}</span>
                <span className={cn(
                  'rounded px-1.5 py-0.5 text-xs',
                  e.status === 'ACTIVE' ? 'bg-success-container text-success' : e.status === 'EXITED' ? 'bg-warning-container text-warning' : 'bg-surface-container-high text-on-surface-variant'
                )}>{e.status}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** Per-type step config editor — a small JSON-backed form per step type. */
function OwnerSelect({value, change}: {value: string; change: (id: string) => void}) {
  const users = useUsers({limit: 100});
  return <Select aria-label="Assignee" value={value} onChange={e => change(e.target.value)}>
    <option value="">Choose assignee</option>
    {users.data?.data.filter(u => u.isActive).map(u => <option key={u.id} value={u.id}>{memberLabel(u)}</option>)}
  </Select>;
}

function StepConfig({ step, onChange, canEmail }: { canEmail: boolean; step: JourneyStep; onChange: (config: Record<string, unknown>) => void }) {
  const set = (key: string, value: unknown) => onChange({ ...step.config, [key]: value });

  switch (step.type) {
    case 'WAIT':
      return (
        <div className="mt-3">
          <label className="mb-1 block text-xs font-medium text-on-surface-variant">Wait (hours)</label>
          <Input type="number" value={String(step.config.delayHours ?? '')} onChange={(e) => set('delayHours', Number(e.target.value))} className="w-32" />
        </div>
      );
    case 'EMAIL':
      return (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <Select aria-label="Send email to" value={String(step.config.toField ?? '')} onChange={e => set('toField', e.target.value)}>
            <option value="">Record owner</option>
            {canEmail && <option value="email">Customer with verified email consent</option>}
          </Select>
          <div>
            <label className="mb-1 block text-xs font-medium text-on-surface-variant">Email body</label>
            <Input value={String(step.config.body ?? step.config.template ?? '')} onChange={(e) => set('body', e.target.value)} />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-on-surface-variant">Subject</label>
            <Input value={String(step.config.subject ?? '')} onChange={(e) => set('subject', e.target.value)} />
          </div>
        </div>
      );
    case 'CONDITION':
      return (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-on-surface-variant">Field</label>
            <Input value={String(step.config.field ?? '')} onChange={(e) => set('field', e.target.value)} />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-on-surface-variant">Equals</label>
            <Input value={String(step.config.equals ?? '')} onChange={(e) => set('equals', e.target.value)} />
          </div>
        </div>
      );
    case 'GOAL':
      return (
        <div className="mt-3">
          <label className="mb-1 block text-xs font-medium text-on-surface-variant">Goal name</label>
          <Input value={String(step.config.name ?? '')} onChange={(e) => set('name', e.target.value)} className="max-w-xs" />
        </div>
      );
    case 'ACTION':
      return (
        <div className="mt-3">
          <label className="mb-1 block text-xs font-medium text-on-surface-variant">Action key</label>
          <Select value={String(step.config.action ?? '')} onChange={(e) => set('action', e.target.value)} className="max-w-xs">
            <option value="">Select an action</option>
            <option value="notify">Notify record owner</option>
            <option value="create_task">Create task</option>
            <option value="http">Webhook</option>
            <option value="assign">Assign</option>
            <option value="set_field">Set field</option>
          </Select>
          {step.config.action === 'notify' && <Input placeholder="Notification title" value={String(step.config.title ?? '')} onChange={e => set('title', e.target.value)} />}
          {step.config.action === 'create_task' && <Input placeholder="Task subject" value={String(step.config.subject ?? '')} onChange={e => set('subject', e.target.value)} />}
          {step.config.action === 'set_field' && <>
            <Input placeholder="Field name" value={String(step.config.field ?? '')} onChange={e => set('field', e.target.value)} />
            <Input placeholder="New value" value={String(step.config.value ?? '')} onChange={e => set('value', e.target.value)} />
          </>}
          {step.config.action === 'assign' && <OwnerSelect value={String(step.config.userId ?? '')} change={id => set('userId', id)} />}
          {step.config.action === 'http' && <Input placeholder="https://" value={String(step.config.url ?? '')} onChange={e => set('url', e.target.value)} />}
        </div>
      );
    case 'EXIT':
    default:
      return null;
  }
}

type Paths = NonNullable<JourneyStep['branches']>;
function BranchEditor({step,steps,change}:{step:JourneyStep;steps:JourneyStep[];change:(branches:Paths)=>void}) {
  const start=steps.findIndex(s=>s.id===step.id)+1;
  const destinations=steps.slice(start);
  const paths:Paths=[...(step.branches??[])];
  if(step.nextStepId && !paths.some(p=>typeof p.condition==='string'))paths.push({condition:'default',nextStepId:step.nextStepId});
  const replace=(i:number,patch:Partial<Paths[number]>)=>change(paths.map((p,j)=>i===j?{...p,...patch}:p));
  return <div className="mt-3 space-y-3">
    {!destinations.length && <p>Add later steps to choose where each path leads.</p>}
    {paths.map((path,i)=>{
      const condition=path.condition;
      const update=(patch:Record<string,unknown>)=>replace(i,{condition:{...(typeof condition==='object'?condition:{}),...patch}});
      return <fieldset key={i} className="grid gap-2 rounded border p-3 sm:grid-cols-2">
        <legend>{typeof condition==='string'?'Otherwise':path.label || 'Rule '+(i+1)}</legend>
        {typeof condition!=='string' && <>
          <label>Record field<Input list="journey-fields" value={condition?.field??''} onChange={e=>update({field:e.target.value})}/></label>
          <label>Comparison<Select value={condition?.operator??''} onChange={e=>update({operator:e.target.value,value:''})}>
            <option value="">Choose comparison</option>
            {Object.entries({eq:'Equals',neq:'Does not equal',gt:'Above',gte:'At least',lt:'Below',lte:'At most',contains:'Contains',in:'One of'}).map(([key,title])=><option value={key} key={key}>{title}</option>)}
          </Select></label>
          <label>Value {condition?.operator==='in'?'(comma separated)':''}
            <Input value={Array.isArray(condition?.value)?condition.value.join(', '):String(condition?.value??'')}
              onChange={e=>update({value:condition?.operator==='in'?e.target.value.split(',').map(v=>v.trim()):e.target.value})}/></label>
        </>}
        <label>Continue at<Select value={path.nextStepId??''} onChange={e=>replace(i,{nextStepId:e.target.value})}>
          <option value="">Choose destination</option>
          {destinations.map((s,j)=><option key={s.id} value={s.id}>{start+j+1}. {s.type} {String(s.config.subject??s.config.action??'')}</option>)}
        </Select></label>
        <button type="button" className="text-start text-error" onClick={()=>change(paths.filter((_,j)=>j!==i))}>Remove path</button>
      </fieldset>;
    })}
    <div className="flex gap-4 text-primary">
      <button type="button" onClick={()=>change([...paths,{condition:{field:'',operator:'eq',value:''}}])}>Add rule</button>
      {!paths.some(p=>typeof p.condition==='string') && <button type="button" onClick={()=>change([...paths,{condition:'default'}])}>Add fallback</button>}
    </div>
    <p className="text-xs">If no rule matches and no fallback is set, the journey ends.</p>
  </div>;
}
