import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/workflow-client/index.js';
import { previewImpact } from '../engine/automation-map.js';
import { retryNotification } from '../engine/notification-intent.js';
import { WorkflowExecutor } from '../engine/executor.js';

const task = vi.hoisted(() => vi.fn().mockResolvedValue({ output: { created: true } }));
vi.mock('../engine/nodes/create-task.node.js', () => ({ handleCreateTaskNode: task }));
const url = process.env.NEXUS_TEST_WORKFLOW_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_workflow_service|nexus_workflow)$/.test(target.pathname)) {
    throw new Error('Expected a local workflow test database');
  }
}

it.skipIf(!url)('previews quote conflicts and recovers a lost intent acknowledgement without repeating work', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = Object.assign(raw, { $read: raw });
  const tenantId = randomUUID();
  const actor = { kind: 'user' as const, userId: 'rep', permissions: ['*'] };
  const trigger = 'quote.sent';
  const nodes = [{ id: 'task', type: 'CREATE_TASK' }, { id: 'notify', type: 'NOTIFY' }];
  const edges = [{ from: 'task', to: 'notify' }];
  try {
    await db.automationRule.createMany({ data: ['draft', 'sent'].map(value => ({
      tenantId, name: value, triggerEvent: trigger, module: 'quote', createdBy: actor.userId,
      actions: [{ type: 'UPDATE_FIELD', config: { field: 'status', value } }],
    })) });
    const impact = await previewImpact(db, tenantId, actor, { name: 'sample', trigger, triggerConditions: {}, nodes }, {});
    expect(impact.conflicts).toEqual(['quote.status']);
    expect(await db.workflowExecution.count({ where: { tenantId } })).toBe(0);
    const workflow = await db.workflowTemplate.create({ data: { tenantId, name: 'sample', nodes, edges, trigger, isActive: true } });
    const run = () => db.workflowExecution.create({ data: {
      tenantId, workflowId: workflow.id, triggerType: trigger, triggerPayload: { ownerId: 'rep' },
    } });
    const execution = await run();
    const lostAck = db.$extends({ query: { outboxMessage: { async createMany({ args, query }) {
      await query(args);
      throw new Error('timeout after commit');
    } } } });
    const executor = new WorkflowExecutor(lostAck as never, {} as never);
    await expect(executor.run(execution.id)).rejects.toThrow('timeout after commit');
    const step = await db.workflowStep.findFirstOrThrow({ where: { executionId: execution.id, status: 'FAILED' } });
    expect(step.error).toBe('timeout after commit');
    const retry = () => retryNotification(db, tenantId, execution.id, step.id, actor);
    await expect(retryNotification(db, tenantId, execution.id, step.id, { ...actor, permissions: [] })).rejects.toThrow();
    expect(await retry()).toEqual({ recovered: true });
    expect(await retry()).toEqual({ recovered: true });
    expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'notification.requested' } })).toBe(1);
    expect(task).toHaveBeenCalledTimes(1);
    await db.workflowTemplate.update({ where: { id: workflow.id }, data: { edges: [{ from: 'task', to: 'task' }] } });
    const loop = await run();
    await expect(executor.run(loop.id)).rejects.toThrow('Cycle limit');
    expect(task).toHaveBeenCalledTimes(2);
    expect(await db.workflowStep.count({ where: { executionId: loop.id, status: 'COMPLETED' } })).toBe(1);
  } finally {
    await db.workflowStep.deleteMany({ where: { execution: { tenantId } } });
    await db.workflowExecution.deleteMany({ where: { tenantId } });
    await db.workflowTemplate.deleteMany({ where: { tenantId } });
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.automationRule.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);
