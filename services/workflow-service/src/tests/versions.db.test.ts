import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/workflow-client/index.js';
import type { WorkflowPrisma } from '../prisma.js';
import { createWorkflowsService } from '../services/workflows.service.js';
import { evaluateConditions } from '../consumers/trigger.consumer.js';

const db = process.env.NEXUS_TEST_WORKFLOW_DATABASE_URL;
it.skipIf(!db)('restores the entire executable definition and safely sequences concurrent edits', async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: db! } } });
  const service = createWorkflowsService(prisma as WorkflowPrisma);
  const tenant = randomUUID();
  const definition = {
    name: 'First', trigger: 'deal.created',
    triggerConditions: { rules: [{ field: 'amount', operator: 'gt', value: 10 }] },
    nodes: [{ id: 'first', type: 'END' }], edges: [],
  };
  try {
    const { id } = await service.createWorkflow(tenant, definition);
    await service.updateWorkflow(tenant, id, {
      trigger: 'deal.won', triggerConditions: {}, nodes: [{ id: 'other', type: 'END' }],
    }, 'editor');
    const [snapshot] = await service.listVersions(tenant, id);
    const restored = await service.rollback(tenant, id, snapshot!.id, 'reviewer');
    expect(restored).toMatchObject({ ...definition, version: 3 });
    expect(evaluateConditions(restored.triggerConditions, { amount: 1 })).toBe(false);
    expect(evaluateConditions(restored.triggerConditions, { amount: 11 })).toBe(true);
    await Promise.all(['X','Y'].map(name => service.updateWorkflow(tenant,id,{name},'editor')));
    expect((await service.listVersions(tenant,id)).map(v => v.version)).toEqual([4,3,2,1]);
    expect((await service.getWorkflow(tenant,id)).version).toBe(5);
    await expect(service.rollback('other',id,snapshot!.id)).rejects.toThrow();
  } finally {
    await prisma.workflowTemplate.deleteMany({ where: { tenantId: tenant } });
    await prisma.$disconnect();
  }
});
