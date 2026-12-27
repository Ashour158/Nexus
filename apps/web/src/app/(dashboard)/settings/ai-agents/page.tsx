'use client';

import { useActivities } from '@/hooks/use-activities';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  CheckCircle2,
  Lock,
  Play,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

type AutonomyLevel = 'DRAFT_ONLY' | 'PROPOSE_APPROVE' | 'AUTO_BOUNDED';

type AgentCatalogEntry = {
  id: string;
  name: string;
  description: string;
  defaultActionType: string;
  targetEntity: string;
};

type AutonomyPolicy = {
  id: string | null;
  agentId: string;
  autonomyLevel: AutonomyLevel;
  vpcOnlyAi: boolean;
  piiRedaction: boolean;
  maxAutoAmount: string | null;
  currency?: string | null;
  reviewerId?: string | null;
  allowedActions: string[];
};

type AgentAction = {
  id: string;
  agentId: string;
  actionType: string;
  targetEntity: string;
  targetId?: string | null;
  status: 'PROPOSED' | 'APPROVED' | 'EXECUTED' | 'REJECTED' | 'UNDONE' | 'FAILED';
  summary: string;
  reasoning?: string | null;
  beforeSnapshot?: Record<string, unknown> | null;
  afterSnapshot?: Record<string, unknown> | null;
  requestedBy: string;
  approvedBy?: string | null;
  undoneBy?: string | null;
  modelUsed?: string | null;
  vpcEnforced: boolean;
  piiRedactedCount: number;
  createdAt: string;
};

async function agentsFetch<T>(path: string, token: string | null, init?: RequestInit): Promise<T> {
  const res = await fetch(`/bff/chatbot/ai/agents${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.error?.message ?? json.error ?? `Request failed (${res.status})`);
  }
  return json.data as T;
}

export default function SovereignAiAgentsPage() {
  const token = useAuthStore((s) => s.accessToken);
  const qc = useQueryClient();
  const userId = useAuthStore(s => s.userId);
  const tenantId = useAuthStore(s => s.tenantId);
  const canReview = useAuthStore(s => s.hasPermission('settings:update'));
  const [drafts, setDrafts] = useState<Record<string, AutonomyPolicy>>({});
  const [piiSample, setPiiSample] = useState(
    'Contact ahmed@almajd.sa (+966501234567), VAT TRN 310122393500003, IBAN SA0380000000608010167519'
  );
  const [piiOutput, setPiiOutput] = useState<{ redactedText: string; redactedCount: number } | null>(null);

  const catalogQuery = useQuery({
    queryKey: ['ai-agents-catalog', tenantId, userId],
    enabled: Boolean(tenantId && userId),
    queryFn: () =>
      agentsFetch<{
        taskPriorityEnabled: boolean;
        globalVpcOnlyAi: boolean;
        vpcLlmConfigured: boolean;
        agents: AgentCatalogEntry[];
      }>('/catalog', token),
  });

  const policiesQuery = useQuery({
    queryKey: ['ai-agents-policies', tenantId, userId],
    enabled: Boolean(tenantId && userId),
    queryFn: () => agentsFetch<AutonomyPolicy[]>('/policies', token),
  });

  const actionsQuery = useQuery({
    queryKey: ['ai-agents-actions', tenantId, userId],
    enabled: Boolean(tenantId && userId),
    queryFn: () => agentsFetch<AgentAction[]>('/actions', token),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['ai-agents-policies'] });
    qc.invalidateQueries({ queryKey: ['ai-agents-actions'] });
  };

  const updatePolicy = useMutation({
    mutationFn: (policy: AutonomyPolicy) =>
      agentsFetch(`/policies/${encodeURIComponent(policy.agentId)}`, token, {
        method: 'PUT',
        body: JSON.stringify({
          autonomyLevel: policy.autonomyLevel,
          vpcOnlyAi: policy.vpcOnlyAi,
          piiRedaction: policy.piiRedaction,
          maxAutoAmount: policy.autonomyLevel === 'AUTO_BOUNDED' ? policy.maxAutoAmount : null,
          allowedActions: policy.autonomyLevel === 'AUTO_BOUNDED' ? policy.allowedActions : [],
          currency: policy.autonomyLevel === 'AUTO_BOUNDED' ? policy.currency : null,
          reviewerId: policy.autonomyLevel === 'AUTO_BOUNDED' ? policy.reviewerId : null,
        }),
      }),
    onSuccess: () => {
      notify.success('Autonomy policy saved');
      invalidate();
    },
    onError: (err) => notify.error('Could not save policy', err.message),
  });

  const runAgent = useMutation({
    mutationFn: (agentId: string) => {
      const sampleInputs: Record<string, Record<string, unknown>> = {
        'whatsapp-quote-agent': {
          customerName: 'Al-Majd Trading Co',
          customerPhone: '+966501234567',
          currency: 'SAR',
          items: [{ sku: 'CRM-ENT', description: 'Enterprise CRM Seats', quantity: 10, unitPrice: 250 }],
        },
        'followup-agent': {
          dealId: 'deal_sample',
          dealName: 'GCC Enterprise Rollout',
          stage: 'PROPOSAL',
          amount: 75000,
          currency: 'SAR',
          daysSinceLastTouch: 11,
          contactEmail: 'buyer@enterprise.sa',
        },
        'data-hygiene-agent': {
          entity: 'Contact',
          recordId: 'cnt_sample',
          record: { email: '  Buyer@Enterprise.SA ', phone: '0501234567', countryCode: 'sa' },
        },
      };
      return agentsFetch<AgentAction>(`/${encodeURIComponent(agentId)}/run`, token, {
        method: 'POST',
        body: JSON.stringify({ input: sampleInputs[agentId] ?? {} }),
      });
    },
    onSuccess: (action) => {
      notify.success(`${action.agentId}: ${action.status}`);
      invalidate();
    },
    onError: (err) => notify.error('Agent run failed', err.message),
  });

  const canUpdateTasks = useAuthStore(s => s.hasPermission('activities:read') && s.hasPermission('activities:update'));
  const priorityEnabled = catalogQuery.data?.taskPriorityEnabled && canUpdateTasks && canReview;
  const [taskId, setTaskId] = useState('');
  const candidates = useActivities({ ownerId: userId ?? undefined, type: 'TASK', overdue: true, status: 'OPEN', limit: 100 },
    { enabled: Boolean(priorityEnabled && userId), allPages: true });
  const priority = useMutation({
    mutationFn: ({ id, verb }: { id: string; verb: 'execute' | 'undo' | 'propose' }) =>
      agentsFetch<AgentAction>(verb === 'propose' ? '/priority-proposals' : '/actions/' + encodeURIComponent(id) + '/' + verb,
        token, { method: 'POST', body: JSON.stringify(verb === 'propose' ? { taskId: id } : {}) }),
    onSuccess: result => {
      setTaskId('');
      notify.success(result.status === 'PROPOSED' ? 'Awaiting independent review' :
        result.status === 'UNDONE' ? 'Previous priority restored' : 'Task priority updated');
    },
    onError: err => notify.error('Priority action unavailable', err.message),
    onSettled: () => { invalidate(); void qc.invalidateQueries({ queryKey: ['activities'] }); },
  });

  const approveAction = useMutation({
    mutationFn: (id: string) =>
      agentsFetch(`/actions/${encodeURIComponent(id)}/approve`, token, { method: 'POST', body: '{}' }),
    onSuccess: () => {
      notify.success('Proposal approved. CRM records remain unchanged.');
      invalidate();
    },
    onError: (err) => notify.error('Approve failed', err.message),
  });

  const rejectAction = useMutation({
    mutationFn: (id: string) =>
      agentsFetch(`/actions/${encodeURIComponent(id)}/reject`, token, { method: 'POST', body: '{}' }),
    onSuccess: () => {
      notify.success('Proposal rejected');
      invalidate();
    },
    onError: (err) => notify.error('Reject failed', err.message),
  });

  const previewPii = useMutation({
    mutationFn: () =>
      agentsFetch<{ redactedText: string; redactedCount: number }>('/pii/preview', token, {
        method: 'POST',
        body: JSON.stringify({ text: piiSample }),
      }),
    onSuccess: (data) => setPiiOutput(data),
    onError: (err) => notify.error('PII preview failed', err.message),
  });

  return (
    <div className="space-y-6 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Bot className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold text-on-surface">Sovereign Grounded AI Agents</h1>
          </div>
          <p className="mt-1 text-sm text-on-surface-variant">
            Agents draft suggestions. Approval records a review decision. A reviewer must separately confirm any eligible task change.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 font-medium text-emerald-800 dark:text-emerald-200">
            <Lock className="h-3.5 w-3.5" />
            {catalogQuery.data?.globalVpcOnlyAi ? 'Global VPC_ONLY_AI Locked' : 'Tenant VPC_ONLY_AI Enforced'}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-outline-variant bg-surface-container-low px-3 py-1 font-medium text-on-surface-variant">
            <ShieldCheck className="h-3.5 w-3.5" />
            {catalogQuery.data?.vpcLlmConfigured ? 'VPC vLLM/Ollama Connected' : 'Deterministic Safe Runtime'}
          </span>
        </div>
      </header>

      {/* Autonomy Matrix & Grounded Agent Launcher */}
      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold text-on-surface">Per-Tenant Autonomy Matrix</h2>
        {policiesQuery.isError ? (
          <div role="alert" className="flex items-center gap-2 rounded-lg border border-error/40 bg-error-container/30 p-3 text-sm text-on-error-container">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            {policiesQuery.error instanceof Error ? policiesQuery.error.message : 'Unable to load policies'}
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-3">
            {(policiesQuery.data ?? []).map((saved) => {
              const key = [tenantId, userId, saved.agentId].join('/');
              const policy = drafts[key] ?? saved;
              const draft = (next: AutonomyPolicy) => setDrafts(current => ({ ...current, [key]: next }));
              const meta = catalogQuery.data?.agents.find((a) => a.id === policy.agentId);
              return (
                <div
                  key={policy.agentId}
                  className="flex flex-col justify-between rounded-lg border border-outline-variant bg-surface-container-lowest p-4"
                >
                  <div>
                    <h3 className="font-semibold text-on-surface">{meta?.name ?? policy.agentId}</h3>
                    <p className="mt-1 text-xs text-on-surface-variant">
                      {meta?.description ?? 'Grounded CRM agent'}
                    </p>

                    <div className="mt-3 space-y-2 text-xs">
                      <label className="block">
                        <span className="text-on-surface-variant">Review policy</span>
                        <select
                          value={policy.autonomyLevel}
                          onChange={(e) =>
                            draft({
                              ...policy,
                              autonomyLevel: e.target.value as AutonomyLevel,
                            })
                          }
                          className="mt-1 w-full rounded border border-outline-variant bg-surface px-2.5 py-1.5 text-xs text-on-surface"
                        >
                          <option value="DRAFT_ONLY">Draft Only</option>
                          <option value="PROPOSE_APPROVE">Propose &amp; Approve</option>
                          <option value="AUTO_BOUNDED">Bounded review</option>
                        </select>
                      </label>

                      {policy.autonomyLevel === 'AUTO_BOUNDED' && <div className="space-y-2">
                        <label className="block">
                          <input type="checkbox" checked={!!meta && policy.allowedActions.includes(meta.defaultActionType)}
                            onChange={e => draft({ ...policy, allowedActions: e.target.checked && meta ? [meta.defaultActionType] : [] })} />
                          {' '}{meta?.defaultActionType}
                        </label>
                        <label className="block">Currency
                          <select className="block w-full border p-1" value={policy.currency ?? ''}
                            onChange={e => draft({ ...policy, currency: e.target.value })}>
                            <option value="">Choose currency</option>
                            {['SAR','AED','EGP','USD','EUR','GBP'].map(code => <option key={code}>{code}</option>)}
                          </select>
                        </label>
                        <label className="block">Review limit
                          <input className="block w-full border p-1" inputMode="decimal" value={policy.maxAutoAmount ?? ''}
                            onChange={e => draft({ ...policy, maxAutoAmount: e.target.value })} />
                        </label>
                        <label className="block">Reviewer user ID
                          <input className="block w-full border p-1" value={policy.reviewerId ?? ''}
                            onChange={e => draft({ ...policy, reviewerId: e.target.value.trim() })} />
                        </label>
                        <p>Choose an active colleague with settings update access. Unpriced proposals require manual review.</p>
                      </div>}
                      <div className="flex items-center justify-between pt-1">
                        <label className="flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={policy.vpcOnlyAi}
                            onChange={(e) =>
                              draft({ ...policy, vpcOnlyAi: e.target.checked })
                            }
                          />
                          VPC_ONLY_AI
                        </label>
                        <label className="flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={policy.piiRedaction}
                            onChange={(e) =>
                              draft({ ...policy, piiRedaction: e.target.checked })
                            }
                          />
                          PII Redaction
                        </label>
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 pt-3 border-t border-outline-variant/60">
                    {canReview && <Button type="button" className="mb-2 w-full" disabled={updatePolicy.isPending ||
                      (policy.autonomyLevel === 'AUTO_BOUNDED' && (!policy.allowedActions.length || !policy.currency || !policy.reviewerId || !policy.maxAutoAmount))}
                      onClick={() => updatePolicy.mutate(policy)}>Save policy</Button>}
                    <Button
                      type="button"
                      variant="secondary"
                      className="w-full"
                      disabled={runAgent.isPending}
                      onClick={() => runAgent.mutate(policy.agentId)}
                    >
                      <Play className="mr-1.5 h-3.5 w-3.5" />
                      Run Grounded Test
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {priorityEnabled && <section className="rounded-xl border border-outline-variant bg-surface p-5 space-y-3">
        <h2 className="font-semibold">Review an overdue task</h2>
        <p className="text-sm">The follow-up agent can propose raising one of your tasks to high priority. An independent reviewer can apply or undo this change while its version matches.</p>
        <label className="block">Your overdue task
          <select className="mt-1 block w-full rounded border bg-surface p-2" value={taskId} onChange={e => setTaskId(e.target.value)}>
            <option value="">Choose a low or normal priority task</option>
            {candidates.data?.data.filter(t => ['LOW','NORMAL'].includes(t.priority)).map(t =>
              <option key={t.id} value={t.id}>{t.subject} · {t.priority}</option>)}
          </select>
        </label>
        {candidates.isError && <button onClick={() => void candidates.refetch()}>Retry loading tasks</button>}
        <Button disabled={!taskId || priority.isPending} onClick={() => priority.mutate({ id: taskId, verb: 'propose' })}>Propose high priority</Button>
      </section>}

      {/* Proposal decisions */}
      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-4 text-sm font-semibold text-on-surface">
          Proposal history
        </h2>
        <p className="mb-3 text-sm text-on-surface-variant">Approval alone leaves CRM records unchanged. Only reviewed overdue task priority changes can be applied or undone when enabled.</p>
        {actionsQuery.isError ? <button className="text-error" onClick={() => void actionsQuery.refetch()}>Retry loading proposal history</button> : actionsQuery.isLoading ? (
          <p className="text-sm text-on-surface-variant">Loading agent action log...</p>
        ) : (actionsQuery.data ?? []).length === 0 ? (
          <p className="text-sm text-on-surface-variant">
            No agent actions yet. Click &ldquo;Run Grounded Test&rdquo; on any agent above to see a proposal.
          </p>
        ) : (
          <div className="space-y-3">
            {(actionsQuery.data ?? []).map((act) => (
              <article
                key={act.id}
                className="rounded-lg border border-outline-variant bg-surface-container-lowest p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-surface-container-high px-2 py-0.5 font-mono text-xs font-semibold">
                        {act.agentId}
                      </span>
                      <span className="rounded bg-primary-container px-2 py-0.5 text-xs font-semibold uppercase text-on-primary-container">
                        {act.actionType === 'OVERDUE_TASK_PRIORITY' ? (act.status === 'FAILED' ? 'Unconfirmed · reconcile task history' : act.status) :
                          ['EXECUTED','UNDONE'].includes(act.status) ? 'Legacy entry · unverified' :
                          act.status === 'APPROVED' ? 'Approved · execution disabled' :
                          act.status === 'PROPOSED' ? 'Proposal · awaiting review' : act.status}
                      </span>
                      {act.vpcEnforced ? (
                        <span className="text-[11px] text-emerald-700 dark:text-emerald-300">
                          VPC-Locked
                        </span>
                      ) : null}
                      {act.piiRedactedCount > 0 ? (
                        <span className="text-[11px] text-on-surface-variant">
                          · {act.piiRedactedCount} PII redacted
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1.5 text-sm font-medium text-on-surface">{act.summary}</p>
                    {act.actionType === 'OVERDUE_TASK_PRIORITY' && act.afterSnapshot?.updatedAt != null && (
                      <p className="text-xs">Verified task version {String(act.beforeSnapshot?.updatedAt)} → {String(act.afterSnapshot.updatedAt)}</p>
                    )}
                    {act.reasoning && !['EXECUTED','UNDONE'].includes(act.status) ? (
                      <p className="mt-1 text-xs text-on-surface-variant">{act.reasoning}</p>
                    ) : null}
                    <p className="mt-1 text-[11px] text-on-surface-variant">
                      {new Date(act.createdAt).toLocaleString()} · Model: {act.modelUsed ?? 'deterministic'}
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {priorityEnabled && act.actionType === 'OVERDUE_TASK_PRIORITY' && act.approvedBy === userId &&
                      ['EXECUTED','APPROVED'].includes(act.status) && <Button disabled={priority.isPending}
                        onClick={() => priority.mutate({ id: act.id, verb: act.status === 'EXECUTED' ? 'undo' : 'execute' })}>
                        {act.status === 'EXECUTED' ? 'Restore previous priority' : 'Apply high priority'}
                      </Button>}
                    {act.status === 'PROPOSED' && canReview && userId !== act.requestedBy ? (
                      <>
                        <Button
                          type="button"
                          onClick={() => approveAction.mutate(act.id)}
                          disabled={approveAction.isPending || policiesQuery.data?.find(row => row.agentId === act.agentId)?.autonomyLevel === 'DRAFT_ONLY'}
                        >
                          <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                          Approve
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          onClick={() => rejectAction.mutate(act.id)}
                          disabled={rejectAction.isPending}
                        >
                          <XCircle className="mr-1.5 h-3.5 w-3.5" />
                          Reject
                        </Button>
                      </>
                    ) : null}

                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Live PII Redaction Proxy Verifier */}
      <section className="rounded-xl border border-outline-variant bg-surface p-5">
        <h2 className="mb-2 text-sm font-semibold text-on-surface">PII Redaction Proxy Tester</h2>
        <div className="flex flex-wrap gap-2">
          <label htmlFor="pii-sample" className="sr-only">
            Sample prompt text to test PII redaction
          </label>
          <input
            id="pii-sample"
            value={piiSample}
            onChange={(e) => setPiiSample(e.target.value)}
            className="flex-1 rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm text-on-surface"
          />
          <Button type="button" variant="secondary" onClick={() => previewPii.mutate()}>
            Test Redaction
          </Button>
        </div>
        {piiOutput ? (
          <div className="mt-3 rounded-lg border border-outline-variant bg-surface-container-low p-3 font-mono text-xs">
            <p className="font-semibold text-on-surface">
              Redacted {piiOutput.redactedCount} sensitive token(s):
            </p>
            <p className="mt-1 text-on-surface-variant">{piiOutput.redactedText}</p>
          </div>
        ) : null}
      </section>
    </div>
  );
}
