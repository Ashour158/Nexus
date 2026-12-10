// An SLA branch must fire on a breach, driven through the executor.
//
// SLA_CHECK used to call this service's own /sla/check over HTTP with the mesh
// token as a Bearer. The route requires a user JWT, so every call was 401'd, the
// node caught the failure and assumed within-SLA, and the "within" edge was taken
// every time. A breached SLA never fired its branch and the run looked clean.
//
// Unpatched failure:
//   expected [ 'sla', 'within-end' ] to contain 'breached-end'
import { describe, expect, it } from 'vitest';
import { WorkflowExecutor } from '../executor.js';

const TENANT = 'tenant-1';

const nodes = [
  { id: 'sla', type: 'SLA_CHECK', config: { entityType: 'deal', entityId: 'deal-1' } },
  { id: 'breached-end', type: 'END', config: {} },
  { id: 'within-end', type: 'END', config: {} },
];

const edges = [
  { from: 'sla', to: 'breached-end', condition: 'breached' },
  { from: 'sla', to: 'within-end', condition: 'within' },
];

function makePrisma(ranNodes: string[]) {
  const execution = {
    id: 'exec-1',
    tenantId: TENANT,
    workflowId: 'wf-1',
    triggerType: 'deal.created',
    triggerPayload: { dealId: 'deal-1' },
    currentNodeId: 'sla',
    status: 'RUNNING',
    workflow: { id: 'wf-1', nodes, edges },
  };
  return {
    workflowExecution: {
      findUnique: async () => execution,
      update: async () => ({}),
    },
    workflowStep: {
      create: async ({ data }: { data: { nodeId: string } }) => {
        ranNodes.push(data.nodeId);
        return { id: `step-${data.nodeId}` };
      },
      findFirst: async () => null,
      update: async () => ({}),
    },
    // The SLA the entity is measured against, and an open breach the scanner has
    // already recorded for it.
    slaDefinition: {
      findMany: async () => [
        {
          id: 'sla-1',
          tenantId: TENANT,
          name: 'First response',
          entityType: 'deal',
          isActive: true,
          timeLimitHours: 4,
          businessHoursOnly: false,
        },
      ],
    },
    slaBreach: { findFirst: async () => ({ id: 'breach-1' }) },
    workflowRunLog: { create: async () => ({}) },
    runLog: { create: async () => ({}) },
  };
}

describe('an SLA breach routes the execution down the breached edge', () => {
  it('takes the breached edge, not the within edge', async () => {
    const ranNodes: string[] = [];
    const prisma = makePrisma(ranNodes);
    const executor = new WorkflowExecutor(prisma as never, { publish: async () => undefined } as never);

    await executor.run('exec-1');

    expect(ranNodes).toContain('breached-end');
    expect(ranNodes).not.toContain('within-end');
  });

  it('refuses to report within-SLA when the evaluator cannot answer', async () => {
    const ranNodes: string[] = [];
    const prisma = makePrisma(ranNodes);
    (prisma as unknown as Record<string, unknown>).slaBreach = {
      findFirst: async () => {
        throw new Error('database unavailable');
      },
    };
    const executor = new WorkflowExecutor(prisma as never, { publish: async () => undefined } as never);

    await expect(executor.run('exec-1')).rejects.toThrow(/SLA_CHECK node "sla" could not evaluate deal\/deal-1/);
    expect(ranNodes).not.toContain('within-end');
  });
});
