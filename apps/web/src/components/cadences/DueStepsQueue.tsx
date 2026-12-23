'use client';

import { accessDenied } from '@/lib/access-denied';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Activity } from '@nexus/shared-types';
import { apiClients } from '@/lib/api-client';
import { useActivities, useCompleteActivity } from '@/hooks/use-activities';
import { useAuthStore } from '@/stores/auth.store';
import { OutreachActions } from '@/components/crm/OutreachActions';
import { Button } from '@/components/ui/button';
import { pending } from '@/components/dashboard/sales-model';

export interface DueStep {
  id: string;
  scheduledAt: string;
  objectType: 'LEAD' | 'CONTACT';
  objectId: string;
  type: 'CALL_TASK' | 'LINKEDIN_TASK' | 'EMAIL' | 'SMS' | 'TASK';
  sequence: string;
  ordinal?: number;
  subject?: string;
  body?: string;
  activity?: Activity;
}

const labels = { CALL_TASK: 'Call', LINKEDIN_TASK: 'LinkedIn task', EMAIL: 'Email', SMS: 'SMS', TASK: 'Task' };
export const stepTitle = (step: DueStep) => labels[step.type] + (step.subject ? ' · ' + step.subject : '');

export function useDueSteps(userId: string, tasks: Activity[], now: Date) {
  const tenant = useAuthStore(s => s.tenantId);
  const query = useQuery({
    queryKey: ['cadences', 'due', userId, tenant],
    queryFn: async () => {
      const all: DueStep[] = [];
      for (;;) {
        const last = all[all.length - 1];
        const cursor = last ? '?' + new URLSearchParams({ afterAt: last.scheduledAt, afterId: last.id }) : '';
        const batch: DueStep[] = await apiClients.cadence.get<DueStep[]>('/rep-steps' + cursor);
        if (last && batch.some(row => row.id === last.id)) throw new Error('Stale queue cursor');
        all.push(...batch);
        if (batch.length < 100) return [...new Map(all.map(step => [step.id, step])).values()];
      }
    },
    enabled: Boolean(userId), refetchInterval: query => accessDenied(query.state.error) ? false : 60_000, retry: false,
  });
  // Existing automated sequences already create CRM tasks. Finish the task
  // directly, never replay the automated worker's email or advance its timer.
  const items = [...(query.data ?? [])];
  for (const task of tasks) {
    if (task.ownerId !== userId || task.type !== 'TASK' || !pending(task) || task.customFields?.source !== 'cadence') continue;
    if (task.dueDate && Date.parse(task.dueDate) > now.getTime()) continue;
    items.push({
      id: task.id, scheduledAt: task.dueDate || task.createdAt, objectId: task.contactId || task.leadId || '',
      objectType: task.contactId ? 'CONTACT' : 'LEAD', activity: task, sequence: 'Cadence task', subject: task.subject,
      type: task.customFields.stepType === 'CALL_TASK' || /\bcall\b/i.test(task.subject) ? 'CALL_TASK' : 'TASK',
    });
  }
  items.sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt) || a.id.localeCompare(b.id));
  return { query, items };
}

export function StepPane({ step, onDone }: { step: DueStep; onDone?: () => void }) {
  const qc = useQueryClient();
  const complete = useCompleteActivity();
  const [disposition, setDisposition] = useState('');
  const options = step.type === 'CALL_TASK' ? ['Connected', 'No answer', 'Voicemail', 'Busy']
    : step.type === 'EMAIL' || step.type === 'SMS' ? ['Sent'] : ['Completed'];
  const record = useMutation({
    mutationFn: async () => {
      if (step.activity) await complete.mutateAsync({ id: step.id, outcome: disposition });
      else {
        const receipt = await apiClients.cadence.post<{ id: string }>('/rep-steps/' + step.id + '/disposition', { disposition });
        if (receipt?.id !== step.id) throw new Error('Missing or mismatched step receipt');
      }
    },
    onError: () => qc.invalidateQueries({ queryKey: ['cadences', 'due'] }),
    onSuccess: async () => {
      qc.setQueriesData<DueStep[]>({ queryKey: ['cadences', 'due'] }, current => current?.filter(s => s.id !== step.id));
      await qc.invalidateQueries({ queryKey: ['cadences', 'due'] });
      onDone?.();
    },
  });
  return (
    <div className="space-y-2 py-4">
      <div className="px-4">
        <p className="text-xs text-on-surface-variant">{step.sequence}{step.ordinal ? ' · Step ' + step.ordinal : ''}</p>
        <h3 className="font-semibold">{stepTitle(step)}</h3>
        <time className="text-xs">{new Date(step.scheduledAt).toLocaleString()}</time>
        {step.type !== 'EMAIL' && step.body && <p className="text-sm">{step.body}</p>}
      </div>
      <OutreachActions target={{
        leadId: step.objectType === 'LEAD' ? step.objectId : undefined,
        contactId: step.objectType === 'CONTACT' ? step.objectId : undefined,
        cadenceExecutionId: step.type === 'EMAIL' && !step.activity ? step.id : undefined,
        emailSubject: step.type === 'EMAIL' ? step.subject : undefined,
        emailBody: step.type === 'EMAIL' ? step.body : undefined,
      }} />
      <div className="flex flex-wrap items-end gap-3 px-4">
        <label className="text-sm">Disposition
          <select className="mt-1 block rounded-lg border bg-surface px-3 py-2" value={disposition}
            onChange={e => setDisposition(e.target.value)} disabled={record.isPending}>
            <option value="">Select outcome</option>
            {[...options, 'Skipped'].map(o => <option key={o} value={o}>{o === 'Sent' ? 'Sent externally (self-reported)' : o}</option>)}
          </select>
        </label>
        <Button disabled={!disposition || record.isPending} onClick={() => record.mutate()}>Save and next</Button>
      </div>
      {record.isError && <p role="alert" className="px-4 text-sm text-error">Unable to confirm this step. Refresh before retrying.</p>}
    </div>
  );
}

export function DueStepsQueue() {
  const userId = useAuthStore(s => s.userId) || '';
  const tasks = useActivities({ ownerId: userId, type: 'TASK', limit: 100 }, { enabled: !!userId, allPages: true });
  const { query, items } = useDueSteps(userId, tasks.data?.data ?? [], new Date());
  if (accessDenied(query.error) || accessDenied(tasks.error)) {
    return <p role="alert">Ask your workspace administrator for activity access to view cadence steps.</p>;
  }
  const current = items[0];
  return (
    <section className="rounded-xl border border-outline-variant bg-surface">
      <h2 className="border-b border-outline-variant px-4 py-3 font-semibold">Due Steps Queue · {items.length}</h2>
      {(query.isError || tasks.isError) && <button className="px-4 py-2 text-error" onClick={() => { void query.refetch(); void tasks.refetch(); }}>Retry unavailable steps</button>}
      {current ? (
        <div className="grid md:grid-cols-[1.4fr_1fr]">
          <StepPane key={current.id} step={current} />
          <div className="max-h-72 overflow-y-auto bg-surface-container-low p-4 text-sm">
            <h3 className="font-medium">Up next</h3>
            {items.slice(1).map(step => <p key={step.id} className="border-b border-outline-variant py-2">{stepTitle(step)} · {step.sequence}</p>)}
            {items.length === 1 && <p>Last due step</p>}
          </div>
        </div>
      ) : <p className="p-4 text-sm">{query.isLoading || tasks.isLoading ? 'Loading steps…' : query.isError || tasks.isError ? 'Queue incomplete' : 'No steps due.'}</p>}
    </section>
  );
}
