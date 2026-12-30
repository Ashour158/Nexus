import type { NexusProducer } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import { createExecutionsService } from './executions.service.js';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';

import { evaluateConditions } from '../consumers/trigger.consumer.js';
import { graphTimers, scheduleForGraph } from './graph-schedule.js';
export { computeNextRunAt } from './graph-schedule.js';

type TimerRow = {
  id:string; version:number; trigger:string; triggerConditions:unknown; nextRunAt:Date | null;
};

// Claim and enqueue in one commit. A transient meter or database failure
// must leave this exact slot due. The usage key is stable across retries.
export async function enqueueTimer(
  prisma: WorkflowPrisma, executions: ReturnType<typeof createExecutionsService>,
  tenantId: string, tpl: TimerRow, now: Date,
) {
  const upcoming = scheduleForGraph(tpl.trigger, tpl.triggerConditions, now);
  if (!upcoming) return null;
  return prisma.$transaction(async tx => {
    const revision = { id: tpl.id, version: tpl.version, isActive: true };
    const claim = await tx.workflowTemplate.updateMany({ where: { ...revision, tenantId, nextRunAt: tpl.nextRunAt }, data: { nextRunAt: upcoming } });
    if (!tpl.nextRunAt || !claim.count) return null;
    const scheduledAt = tpl.nextRunAt.toISOString();
    const payload = { scheduledAt, workflowId: tpl.id, trigger: tpl.trigger };
    if (!evaluateConditions(tpl.triggerConditions, payload)) return null;
    const eventId = 'timer:' + tpl.id + ':' + scheduledAt;
    // Legacy deployments could have recorded the execution before losing the
    // acknowledgement. Avoid a unique violation that aborts the transaction.
    const prior = await tx.workflowExecution.findFirst({
      where: { tenantId, workflowId: tpl.id, triggerEventId: eventId }, select: { id: true },
    });
    if (prior) return null;
    const row = await executions.createExecutionForEvent(
      tenantId, tpl.id, tpl.trigger, payload, eventId, { tx, dueAt: now },
    );
    if (row) await tx.workflowTemplate.updateMany({
      where: { ...revision, tenantId, nextRunAt: upcoming }, data: { lastRunAt: now },
    });
    return row;
  }, { timeout: 15000 });
}

export function startScheduleTrigger(
  prisma: WorkflowPrisma,
  producer: NexusProducer,
  logger: { warn: (obj: unknown, msg?: string) => void; info?: (obj: unknown, msg?: string) => void },
  intervalMs = Number(process.env.WORKFLOW_SCHEDULE_TICK_MS ?? '60000')
): NodeJS.Timeout {
  const executions = createExecutionsService(prisma, producer);
  const tickMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 60_000;
  let running = false; // reentrancy guard

  const tick = async () => {
    if (running) return; // previous tick still in flight — skip
    running = true;
    try {
      const now = new Date();
      // A timer has no request context, so it builds one per tenant: the enumeration
      // is ids only, and each tenant's templates are claimed and started inside that
      // tenant's scope. Unbound, the scoped client matches nothing and says nothing.
      const tenants = await activeTenants(rawClientOf(prisma), 'WorkflowTemplate');

      for (const tenantId of tenants) await runInTenantScope({ tenantId }, async () => {
        let after: string | undefined;
        const take = 200;
        for (;;) {
          const templates = await prisma.workflowTemplate.findMany({
            where: { tenantId, trigger: { in: graphTimers }, isActive: true,
              OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }],
              ...(after ? { id: { gt: after } } : {}) },
            select: { id: true, version: true, trigger: true, triggerConditions: true, nextRunAt: true },
            take, orderBy: { id: 'asc' },
          });
          for (const tpl of templates) {
            try {
              if (tpl.nextRunAt && now.getTime() - tpl.nextRunAt.getTime() > 2 * tickMs) {
                logger.warn({ workflowId: tpl.id, lagMs: now.getTime() - tpl.nextRunAt.getTime() }, 'Workflow timer overdue');
              }
              const execution = await enqueueTimer(prisma, executions, tenantId, tpl, now);
              if (execution) await executions.resumeDueExecution(execution.id);
            } catch (err) {
              logger.warn({ err, workflowId: tpl.id }, 'Scheduled workflow start failed');
            }
          }
          if (templates.length < take) break;
          after = templates[templates.length - 1].id;
        }
      });
    } catch (err) {
      logger.warn({ err }, 'Schedule trigger tick failed');
    } finally {
      running = false;
    }
  };

  const handle = setInterval(() => {
    void tick();
  }, tickMs);
  if (typeof handle.unref === 'function') handle.unref();
  return handle;
}
