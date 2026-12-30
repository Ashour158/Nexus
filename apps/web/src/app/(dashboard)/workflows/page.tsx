'use client';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { useAuthStore } from '@/stores/auth.store';


import { useMemo, useState, type JSX } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { WorkflowPreview } from '@/components/workflow-preview';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime } from '@/lib/format';
import { Workflow as WorkflowIcon } from 'lucide-react';
import {
  CRMEmptyState,
  CRMModuleShell,
  CRMPageHeader,
  CRMSegmentedControl,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';

interface Workflow {
  id: string;
  name: string;
  trigger: string;
  nextRunAt?: string | null;
  isActive: boolean;
  createdAt: string;
}

interface Execution {
  id: string;
  workflowId: string;
  status: 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'PENDING';
  startedAt: string;
  completedAt: string | null;
}

function statusTone(status: Execution['status']): 'blue' | 'emerald' | 'rose' | 'amber' | 'slate' {
  if (status === 'RUNNING') return 'blue';
  if (status === 'COMPLETED') return 'emerald';
  if (status === 'FAILED') return 'rose';
  if (status === 'PAUSED') return 'amber';
  return 'slate';
}

interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export default function WorkflowsPage(): JSX.Element {
  return <ModuleGate path="/workflows"><WorkflowsPageContent /></ModuleGate>;
}

function WorkflowsPageContent() {
  const canCreate = useAuthStore(s => s.hasPermission('workflows:create'));
  const canEdit = useAuthStore(s => s.hasPermission('workflows:update'));
  const canExecute = useAuthStore(s => s.hasPermission('workflows:execute'));
  const router = useRouter();
  const qc = useQueryClient();

  const [tab, setTab] = useState<'workflows' | 'executions'>('workflows');
  const workflowsQuery = useQuery({
    queryKey: ['workflows', 'list'],
    queryFn: () =>
      apiClients.workflow.get<Paginated<Workflow>>('/workflows', {
        params: { page: 1, limit: 100 },
      }),
  });
  const executionsQuery = useQuery({
    queryKey: ['workflows', 'executions'],
    queryFn: () =>
      apiClients.workflow.get<Paginated<Execution>>('/executions', {
        params: { page: 1, limit: 100 },
      }),
  });

  const toggle = useMutation({
    mutationFn: ({ workflowId, active }: { workflowId: string; active: boolean }) =>
      active
        ? apiClients.workflow.post(`/workflows/${workflowId}/activate`, {})
        : apiClients.workflow.post(`/workflows/${workflowId}/deactivate`, {}),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['workflows', 'list'] });
    },
  });
  const workflows = useMemo(
    () => workflowsQuery.data?.data ?? [],
    [workflowsQuery.data]
  );
  const executions = useMemo(
    () => executionsQuery.data?.data ?? [],
    [executionsQuery.data]
  );
  const workflowNames = useMemo(
    () =>
      new Map<string, string>(
        workflows.map((workflow) => [workflow.id, workflow.name])
      ),
    [workflows]
  );

  if (accessDenied(workflowsQuery.error)) return <PermissionDenied />;
  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={WorkflowIcon}
        title="Workflows"
        description="Automation workflows and recent execution history."
        actions={canCreate && workflowsQuery.isSuccess && <Button onClick={() => router.push('/workflows/new')}>+ New Workflow</Button>}
      />
      <CRMToolbar>
        <CRMSegmentedControl
          value={tab}
          onChange={setTab}
          options={[
            { value: 'workflows', label: 'Workflows' },
            { value: 'executions', label: 'Executions' },
          ]}
        />
      </CRMToolbar>

      {tab === 'workflows' ? (
        <CRMTableShell>
          {workflowsQuery.isLoading ? (
            <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          ) : workflowsQuery.isError ? (
            <p role="alert">Workflows unavailable. <button className="underline" onClick={() => void workflowsQuery.refetch()}>retry</button>.</p>
          ) : workflows.length === 0 ? (
            <CRMEmptyState icon={WorkflowIcon} title="No workflows configured." />
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-surface-container-low text-start text-xs uppercase text-on-surface-variant">
                <tr><th className="px-3 py-2">Name</th><th>Trigger</th><th>Status</th><th>Created</th><th className="text-end pe-3">Actions</th></tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {workflows.map((workflow) => (
                  <tr key={workflow.id}>
                    <td className="px-3 py-2 font-medium">{workflow.name}</td>
                    <td>{workflow.trigger}
                      {workflow.isActive && ['schedule','schedule.cron'].includes(workflow.trigger) &&
                        <div className="text-xs">{workflow.nextRunAt ? 'Next run · '+new Date(workflow.nextRunAt).toLocaleString() : 'Awaiting schedule. Check settings.'}</div>}
                    </td>
                    <td>
                      <CRMStatusBadge tone={workflow.isActive ? 'emerald' : 'slate'}>
                        {workflow.isActive ? 'Active' : 'Inactive'}
                      </CRMStatusBadge>
                    </td>
                    <td>{formatDateTime(workflow.createdAt)}</td>
                    <td className="pe-3 text-end">
                      <div className="inline-flex gap-1">
                        <Button
                          variant="secondary"
                          onClick={() => router.push(`/workflows/${workflow.id}`)}
                        >
                          {canEdit ? 'Builder' : 'View'}
                        </Button>
                        {canEdit && <Button
                          variant="secondary"
                          onClick={() =>
                            toggle.mutate({ workflowId: workflow.id, active: !workflow.isActive })
                          }
                          disabled={toggle.isPending}
                        >
                          {workflow.isActive ? 'Deactivate' : 'Activate'}
                        </Button>}
                        {canExecute && <WorkflowPreview id={workflow.id} name={workflow.name} />}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CRMTableShell>
      ) : (
        <CRMTableShell>
          {executionsQuery.isLoading ? (
            <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
          ) : accessDenied(executionsQuery.error) ? <PermissionDenied /> : executionsQuery.isError ? (
            <p role="alert">Execution history unavailable. <button className="underline" onClick={() => void executionsQuery.refetch()}>retry</button>.</p>
          ) : executions.length === 0 ? (
            <CRMEmptyState icon={WorkflowIcon} title="No executions yet." />
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-surface-container-low text-start text-xs uppercase text-on-surface-variant">
                <tr><th className="px-3 py-2">Workflow</th><th>Status</th><th>Started At</th><th>Duration</th></tr>
              </thead>
              <tbody className="divide-y divide-outline-variant">
                {executions.map((execution) => {
                  const durationMs = execution.completedAt
                    ? new Date(execution.completedAt).getTime() - new Date(execution.startedAt).getTime()
                    : Date.now() - new Date(execution.startedAt).getTime();
                  const seconds = Math.max(0, Math.floor(durationMs / 1000));
                  return (
                    <tr key={execution.id}>
                      <td className="px-3 py-2 font-mono text-xs">
                        {workflowNames.get(execution.workflowId) ?? execution.workflowId}
                      </td>
                      <td>
                        <CRMStatusBadge tone={statusTone(execution.status)}>{execution.status}</CRMStatusBadge>
                      </td>
                      <td>{formatDateTime(execution.startedAt)}</td>
                      <td>{seconds}s</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </CRMTableShell>
      )}
    </CRMModuleShell>
  );
}
