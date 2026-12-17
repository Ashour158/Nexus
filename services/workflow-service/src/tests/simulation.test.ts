import { describe, expect, it, vi } from 'vitest';
import { previewGraph } from '../engine/simulate.js';
import { createExecutionsService } from '../services/executions.service.js';
import type { WorkflowPrisma } from '../prisma.js';

function graph(edges: {from: string; to: string; condition?: string}[]) {
  return {
    nodes: [
      { id: 'branch', type: 'CONDITION', config: { field: 'amount', operator: 'gt', value: 10 } },
      { id: 'email', type: 'EMAIL', config: { to: 'demo@example.test' } },
      { id: 'webhook', type: 'WEBHOOK', config: { url: 'https://example.test/events' } },
      { id: 'end', type: 'END' },
    ], edges,
  };
}

describe('Workflow preview', () => {
  it('traces the correct branch without a producer, writes or HTTP', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    try {
      const sample = graph([
        { from: 'branch', to: 'email', condition: 'true' },
        { from: 'branch', to: 'end', condition: 'false' },
        { from: 'email', to: 'webhook' }, { from: 'webhook', to: 'end' },
      ]);
      const positive = await previewGraph('tenant', { kind: 'user', permissions: ['*'] }, sample, { amount: 11 });
      expect(positive.reason).toContain('No actions executed');
      expect(positive.steps.map(s => s.nodeId)).toEqual(['branch', 'email', 'webhook', 'end']);
      const negative = await previewGraph('tenant', { kind: 'user', permissions: ['*'] }, sample, { amount: 1 });
      expect(negative.steps.map(s => s.nodeId)).toEqual(['branch', 'end']);
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stops on a cycle', async () => {
    const sample = graph([{ from: 'branch', to: 'branch', condition: 'true' }, { from: 'branch', to: 'end', condition: 'false' }]);
    await expect(previewGraph('tenant', { kind: 'user', permissions: ['*'] }, sample, { amount: 11 })).resolves.toMatchObject({ reason: expect.stringContaining('cycle') });
  });

  it('scopes both counts and results to the selected workflow before paging', async () => {
    const count = vi.fn().mockResolvedValue(2);
    const findMany = vi.fn().mockResolvedValue([]);
    const db = { workflowExecution: { count, findMany }, $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn({ workflowExecution: { count, findMany } }) };
    await createExecutionsService(db as unknown as WorkflowPrisma, {} as never).listExecutions('tenant', 2, 20, 'flow');
    const where = { tenantId: 'tenant', workflowId: 'flow' };
    expect(count).toHaveBeenCalledWith({ where });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where, take: 20, skip: 20 }));
  });
});
