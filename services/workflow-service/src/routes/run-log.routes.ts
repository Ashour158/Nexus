import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, NotFoundError, ValidationError, requirePermission } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import { RUN_KINDS, buildHeader, createRunLog, renderRunLogText, type RunKind } from '../services/run-log.js';

/**
 * Readable run logs.
 *
 *   GET /api/v1/runs/:kind/:id/log            JSON entries
 *   GET /api/v1/runs/:kind/:id/log?format=text  plain-text timeline (what an admin reads)
 *
 * Both are tenant-scoped: the run is loaded first with `tenantId` in the filter,
 * so another tenant's run id is a 404, never a log.
 */

const ParamsSchema = z.object({
  kind: z.enum(RUN_KINDS as [RunKind, ...RunKind[]]),
  id: z.string().min(1).max(64),
});

const QuerySchema = z.object({
  format: z.enum(['json', 'text']).default('json'),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});

interface RunContext {
  title?: string | null;
  status?: string | null;
  trigger?: string | null;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  extra?: Record<string, string | number | null | undefined>;
}

/**
 * Load the owning row for a run so the log can be described (and so a run in
 * another tenant is not readable). Returns null when the run does not exist in
 * this tenant.
 */
async function loadRunContext(
  prisma: WorkflowPrisma,
  tenantId: string,
  kind: RunKind,
  id: string
): Promise<RunContext | null> {
  if (kind === 'workflow_execution') {
    const row = await prisma.workflowExecution.findFirst({
      where: { id, tenantId },
      include: { workflow: { select: { name: true } } },
    });
    if (!row) return null;
    return {
      title: row.workflow?.name ?? row.workflowId,
      status: row.status,
      trigger: row.triggerType,
      startedAt: row.startedAt,
      finishedAt: row.completedAt,
      extra: { 'Error': row.error ?? undefined },
    };
  }

  if (kind === 'automation_rule_run') {
    const row = await prisma.automationRuleRun.findFirst({
      where: { id, tenantId },
      include: { rule: { select: { name: true } } },
    });
    if (!row) return null;
    return {
      title: row.rule?.name ?? row.ruleId,
      status: row.status,
      trigger: (row as { triggerKind?: string }).triggerKind === 'schedule' ? 'schedule' : row.eventId,
      startedAt: row.ranAt,
      finishedAt: row.ranAt,
      extra: { 'Event': row.eventId, 'Error': row.error ?? undefined },
    };
  }

  if (kind === 'scheduled_action') {
    const row = await prisma.scheduledAutomationAction.findFirst({ where: { id, tenantId } });
    if (!row) return null;
    return {
      title: `${row.module} ${row.origin === 'date' ? 'date trigger' : 'delayed action'}`,
      status: row.status,
      trigger: row.origin,
      startedAt: row.runAt,
      finishedAt: row.firedAt,
      extra: { 'Entity': row.entityId, 'Error': row.error ?? undefined },
    };
  }

  if (kind === 'escalation') {
    const row = await prisma.escalationInstance.findFirst({ where: { id, tenantId } });
    if (!row) return null;
    return {
      title: `${row.module} escalation`,
      status: row.status,
      trigger: 'escalation rule',
      startedAt: row.startedAt,
      finishedAt: row.resolvedAt,
      extra: { 'Record': row.recordId, 'Tier': row.currentTier },
    };
  }

  // approval_request — the approval rows live in approval-service's database, so
  // this service can only render the log entries it wrote about the decision.
  const entries = await prisma.runLogEntry.findMany({
    where: { tenantId, runKind: 'approval_request', runId: id },
    take: 1,
    orderBy: { createdAt: 'asc' },
  });
  if (entries.length === 0) return null;
  return { title: 'Approval request', trigger: 'approval-service event' };
}

export async function registerRunLogRoutes(app: FastifyInstance, prisma: WorkflowPrisma): Promise<void> {
  const runLog = createRunLog(prisma as never);

  await app.register(
    async (r) => {
      r.get(
        '/runs/:kind/:id/log',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const params = ParamsSchema.safeParse(request.params);
          if (!params.success) throw new ValidationError('Invalid run reference', params.error.flatten());
          const query = QuerySchema.safeParse(request.query);
          if (!query.success) throw new ValidationError('Invalid query', query.error.flatten());

          const jwt = request.user as JwtPayload;
          const ctx = await loadRunContext(prisma, jwt.tenantId, params.data.kind, params.data.id);
          if (!ctx) throw new NotFoundError(`Run ${params.data.kind}/${params.data.id} not found`);

          const entries = await runLog.read(params.data.kind, params.data.id, query.data.limit);

          if (query.data.format === 'text') {
            const text = renderRunLogText(
              buildHeader({
                runKind: params.data.kind,
                runId: params.data.id,
                tenantId: jwt.tenantId,
                ...ctx,
              }),
              entries
            );
            return reply.type('text/plain; charset=utf-8').send(text);
          }

          return reply.send({
            success: true,
            data: {
              runKind: params.data.kind,
              runId: params.data.id,
              context: ctx,
              entries,
            },
          });
        }
      );

      /** Recent runs for a tenant, newest first — the "what happened lately" view. */
      r.get(
        '/runs/recent',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const query = z
            .object({
              kind: z.enum(RUN_KINDS as [RunKind, ...RunKind[]]).optional(),
              limit: z.coerce.number().int().min(1).max(100).default(25),
            })
            .safeParse(request.query);
          if (!query.success) throw new ValidationError('Invalid query', query.error.flatten());
          const jwt = request.user as JwtPayload;

          const rows = await prisma.runLogEntry.findMany({
            where: {
              tenantId: jwt.tenantId,
              ...(query.data.kind ? { runKind: query.data.kind } : {}),
            },
            orderBy: { createdAt: 'desc' },
            take: query.data.limit,
          });
          return reply.send({ success: true, data: rows });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
