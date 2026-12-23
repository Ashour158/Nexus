import { usageGuard } from '@nexus/service-utils';
import { randomUUID } from 'node:crypto';
import { NotFoundError } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import { WorkflowExecutor } from '../engine/executor.js';
import type { NexusProducer } from '@nexus/kafka';

type WorkflowExecutionRow = Awaited<ReturnType<WorkflowPrisma['workflowExecution']['create']>>;

export interface CreateExecutionOptions {
  /**
   * The source domain-event id when a Kafka event is starting this execution.
   * Stored on the row so the unique index `[workflowId, triggerEventId]` can
   * reject a second execution for the same (workflow, event) pair.
   */
  triggerEventId?: string;
}

export function createExecutionsService(prisma: WorkflowPrisma, producer: NexusProducer) {
  const executor = new WorkflowExecutor(prisma, producer);

  return {
    async createExecution(
      tenantId: string,
      workflowId: string,
      triggerType: string,
      triggerPayload: Record<string, unknown>,
      options: CreateExecutionOptions = {}
    ) {
      await usageGuard.check(tenantId, 'workflow_runs', workflowId + ':' + (options.triggerEventId?.trim() || randomUUID()));
      return prisma.workflowExecution.create({
        data: {
          tenantId,
          workflowId,
          triggerType,
          triggerPayload: triggerPayload as object,
          triggerEventId: options.triggerEventId ?? null,
          status: 'RUNNING',
        },
      });
    },

    /**
     * Start the execution for a consumed domain event, at most once per
     * (workflow, event id).
     *
     * Why the database and not the consumer's idempotency store: NexusConsumer's
     * store is Redis/LRU-backed and per consumer group, so it protects a running
     * process from a redelivery inside its TTL, and nothing else. A restart, a
     * rebalance replaying from an earlier offset, or a DLQ replay after a crash
     * all arrive with the store cold — and a second `deal.created` then started a
     * second execution of the same workflow. The unique index on
     * `WorkflowExecution[workflowId, triggerEventId]` makes the claim durable and
     * atomic with the effect it guards: the row that proves the event was
     * consumed IS the execution it started, so there is no window where a receipt
     * exists without an execution (or the reverse).
     *
     * The key is per workflow, not per event: one event legitimately starts one
     * execution of every workflow that matches it.
     *
     * Returns null when this event already started an execution for this
     * workflow. The caller must NOT run anything in that case: the executor has
     * no step-level checkpoint, so re-running an existing execution would repeat
     * the side effects of every node that already completed.
     */
    async createExecutionForEvent(
      tenantId: string,
      workflowId: string,
      triggerType: string,
      triggerPayload: Record<string, unknown>,
      eventId: string | undefined
    ): Promise<WorkflowExecutionRow | null> {
      const triggerEventId = typeof eventId === 'string' ? eventId.trim() : '';
      // No event id means no identity to dedupe on (the framework falls back to
      // the Kafka offset, which the handler does not receive). Create as before
      // rather than drop the trigger; the caller logs the gap.
      try {
        await usageGuard.check(tenantId, 'workflow_runs', workflowId + ':' + (triggerEventId || randomUUID()));
      } catch (error) {
        // A definitive plan denial cannot succeed on broker redelivery. Record
        // the decision once in run history, without executing any nodes.
        if ((error as { code?: string } | null)?.code !== 'PLAN_LIMIT_REACHED') throw error;
        try {
          await prisma.workflowExecution.create({
            data: {
              tenantId, workflowId, triggerType, triggerEventId: triggerEventId || null,
              triggerPayload: {}, status: 'FAILED', completedAt: new Date(),
              error: 'Workflow run limit reached. Review workspace usage before starting a new run.',
            },
          });
        } catch (writeError) {
          if (!triggerEventId || (writeError as { code?: string } | null)?.code !== 'P2002') throw writeError;
        }
        return null;
      }
      if (triggerEventId.length === 0) {
        return prisma.workflowExecution.create({
          data: {
            tenantId,
            workflowId,
            triggerType,
            triggerPayload: triggerPayload as object,
            status: 'RUNNING',
          },
        });
      }
      try {
        return await prisma.workflowExecution.create({
          data: {
            tenantId,
            workflowId,
            triggerType,
            triggerPayload: triggerPayload as object,
            triggerEventId,
            status: 'RUNNING',
          },
        });
      } catch (err) {
        // P2002 = unique constraint violation on [workflowId, triggerEventId]:
        // this event already started an execution of this workflow.
        if ((err as { code?: string } | null)?.code === 'P2002') return null;
        throw err;
      }
    },

    async runExecution(executionId: string) {
      await executor.run(executionId);
    },

    /**
     * Resume a PAUSED execution that is waiting on an APPROVAL_REQUEST node,
     * following the approved/rejected branch. Delegates idempotency + branch
     * selection to the executor. Returns true when a resume was performed.
     */
    async resumeFromApproval(executionId: string, outcome: 'approved' | 'rejected') {
      return executor.resumeFromApproval(executionId, outcome);
    },

    /**
     * Correlate an approval event back to the PAUSED workflow execution that
     * created it. We only ever edit workflow-service, so we cannot guarantee
     * the approval-service echoes our `workflowExecutionId` back in the event.
     * Two strategies, most reliable first:
     *   1. An explicit workflowExecutionId carried in the event payload (or its
     *      nested `data` / `metadata`). Verified to be a PAUSED execution.
     *   2. The approval `requestId`: the APPROVAL_REQUEST node stored the
     *      approval-service request id on its WorkflowStep output as
     *      `approvalRequestId`. Find that step, then its PAUSED execution.
     */
    async findPausedExecutionForApproval(
      tenantId: string,
      payload: Record<string, unknown>
    ): Promise<string | null> {
      const nested = (payload.data ?? payload.metadata) as Record<string, unknown> | undefined;
      const explicit =
        (payload.workflowExecutionId as string | undefined) ??
        (nested?.workflowExecutionId as string | undefined);

      if (typeof explicit === 'string' && explicit.length > 0) {
        const exec = await prisma.workflowExecution.findFirst({
          where: { id: explicit, tenantId, status: 'PAUSED' },
          select: { id: true },
        });
        if (exec) return exec.id;
      }

      const requestId =
        (payload.requestId as string | undefined) ??
        (payload.approvalRequestId as string | undefined) ??
        (nested?.requestId as string | undefined);
      if (typeof requestId !== 'string' || requestId.length === 0) return null;

      // The approval node persisted `approvalRequestId` on its step output.
      const step = await prisma.workflowStep.findFirst({
        where: {
          nodeType: 'APPROVAL_REQUEST',
          execution: { tenantId, status: 'PAUSED' },
          output: { path: ['approvalRequestId'], equals: requestId },
        },
        orderBy: { startedAt: 'desc' },
        select: { executionId: true },
      });
      return step?.executionId ?? null;
    },

    async listExecutions(tenantId: string, page: number, limit: number, workflowId?: string) {
      const where = workflowId ? { tenantId, workflowId } : { tenantId };
      const p = Math.max(1, page);
      const l = Math.min(100, Math.max(1, limit));
      const skip = (p - 1) * l;
      // Callback form: on the tenant-scoped client an array of delegate calls
      // commits each element before the batch is rejected (A10).
      const [total, data] = await prisma.$transaction(async (tx) => {
        const total = await tx.workflowExecution.count({ where });
        const data = await tx.workflowExecution.findMany({
          where,
          skip,
          take: l,
          orderBy: { startedAt: 'desc' },
        });
        return [total, data] as const;
      });
      return { data, total, page: p, limit: l, totalPages: Math.max(1, Math.ceil(total / l)) };
    },

    async getExecution(tenantId: string, id: string) {
      const row = await prisma.workflowExecution.findFirst({
        where: { id, tenantId },
        include: { steps: true },
      });
      if (!row) throw new NotFoundError('WorkflowExecution', id);
      return row;
    },

    async getExecutionLog(tenantId: string, id: string, limit = 100) {
      const row = await prisma.workflowExecution.findFirst({ where: { id, tenantId } });
      if (!row) throw new NotFoundError('WorkflowExecution', id);
      return prisma.workflowStep.findMany({
        where: { executionId: id },
        orderBy: { startedAt: 'asc' },
        take: Math.min(500, Math.max(1, limit)),
      });
    },

    async cancelExecution(tenantId: string, id: string) {
      const row = await prisma.workflowExecution.findFirst({ where: { id, tenantId } });
      if (!row) throw new NotFoundError('WorkflowExecution', id);
      if (row.status !== 'RUNNING' && row.status !== 'PAUSED') return row;
      return prisma.workflowExecution.update({
        where: { id },
        data: { status: 'CANCELLED', completedAt: new Date() },
      });
    },

    async resumePausedExecutions() {
      const rows = await prisma.workflowExecution.findMany({
        where: { status: 'PAUSED', resumeAt: { lte: new Date() } },
        select: { id: true },
      });
      for (const r of rows) {
        await executor.resume(r.id);
      }
      return rows.length;
    },
  };
}

export type ExecutionsService = ReturnType<typeof createExecutionsService>;
