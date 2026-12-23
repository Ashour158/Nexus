import { patchSchema } from '@nexus/validation';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, NotFoundError, ValidationError, requirePermission } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import { buildHeader, createRunLog, renderRunLogText } from '../services/run-log.js';
import {
  AUTOMATION_MODULES,
  SUPPORTED_OPERATORS,
  buildMetaCatalog,
  buildBuilderMeta,
  createAutomationRulesService,
  type AutomationRuleInput,
} from '../services/automation-rules.service.js';
import { SUPPORTED_ACTION_TYPES } from '../engine/automation-actions.js';
import { describeRule, validateRuleDraft } from '../services/rule-describe.js';
import { previewSchedule } from '../services/rule-schedule.js';

const DelayUnitEnum = z.enum(['minutes', 'hours', 'days']);

const IdParamSchema = z.object({ id: z.string().cuid() });

const ConditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(SUPPORTED_OPERATORS as [string, ...string[]]),
  value: z.unknown().optional(),
});

const ActionSchema = z.object({
  type: z.enum(SUPPORTED_ACTION_TYPES as [string, ...string[]]),
  config: z.record(z.string(), z.unknown()).refine(config => !('_raw' in config), 'Enter a valid action configuration').default({}),
});

const ScheduledActionSchema = z.object({
  delay: z.object({ value: z.number().min(0), unit: DelayUnitEnum }),
  action: ActionSchema,
});

const DateTriggerSchema = z.object({
  dateField: z.string().min(1).max(100),
  offset: z.number().int().min(0).default(0),
  unit: DelayUnitEnum.default('days'),
  direction: z.enum(['before', 'after']).default('before'),
  isActive: z.boolean().default(true),
});

const RuleShape = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  module: z.string().min(1).max(50),
  // A recurring-schedule rule has no domain event; it carries the sentinel
  // 'schedule' so the field stays required and the list view can show it.
  triggerEvent: z.string().min(1).max(100).optional(),
  triggerType: z.enum(['record_action', 'field_update', 'date_time', 'scheduled', 'schedule']).default('record_action'),
  triggerConfig: z.record(z.string(), z.unknown()).default({}),
  conditions: z.array(ConditionSchema).default([]),
  // date_time rules drive their behaviour off dateTriggers, not instant actions,
  // so `actions` is only required to be non-empty for the firing trigger types.
  actions: z.array(ActionSchema).default([]),
  scheduledActions: z.array(ScheduledActionSchema).default([]),
  dateTriggers: z.array(DateTriggerSchema).default([]),
  isActive: z.boolean().default(true),
});

/**
 * Cross-field check: triggerEvent must belong to module per the AUTOMATION_MODULES
 * catalog. Skipped when either field is absent (partial PATCH) since we can't
 * resolve the pair without loading the existing rule.
 */
function refineTriggerForModule(
  val: {
    module?: string;
    triggerEvent?: string;
    triggerType?: string;
    actions?: unknown[];
    scheduledActions?: unknown[];
    dateTriggers?: unknown[];
  },
  ctx: z.RefinementCtx
): void {
  // A rule must actually do something: at least one instant action, one delayed
  // action, or (for date_time) a date trigger. Only enforced when the relevant
  // arrays are present (so partial PATCH bodies aren't rejected spuriously).
  if (val.actions !== undefined && val.scheduledActions !== undefined) {
    const hasInstant = (val.actions?.length ?? 0) > 0;
    const hasDelayed = (val.scheduledActions?.length ?? 0) > 0;
    const hasDate = (val.dateTriggers?.length ?? 0) > 0;
    if (!hasInstant && !hasDelayed && !hasDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['actions'],
        message: 'A rule must define at least one action, scheduledAction, or dateTrigger',
      });
    }
    if (val.triggerType === 'date_time' && !hasDate && !hasInstant) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dateTriggers'],
        message: 'A date_time rule needs at least one dateTrigger (and actions to fire)',
      });
    }
  }

  if (val.triggerType === 'schedule') {
    // A scheduled rule runs on a clock, not on a record, so there is no event to
    // validate against the module catalog. The schedule itself is validated by
    // validateScheduledRule in the service (and previewed by the builder).
    return;
  }

  if (val.module === undefined || val.triggerEvent === undefined) return;
  const allowed = AUTOMATION_MODULES[val.module];
  if (!allowed) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['module'],
      message: `Unknown module "${val.module}"`,
    });
    return;
  }
  if (!allowed.includes(val.triggerEvent)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['triggerEvent'],
      message: `triggerEvent "${val.triggerEvent}" is not valid for module "${val.module}"`,
    });
  }
}

const CreateRuleSchema = RuleShape.superRefine(refineTriggerForModule);

/**
 * Normalize a body before validation: a scheduled rule's `triggerEvent` is the
 * sentinel 'schedule', so a builder payload that omits it still saves.
 */
function normalizeRuleBody(body: unknown): unknown {
  if (!body || typeof body !== 'object') return body;
  const obj = { ...(body as Record<string, unknown>) };
  if (obj.triggerType === 'schedule' && obj.triggerEvent === undefined) {
    obj.triggerEvent = 'schedule';
  }
  return obj;
}

const UpdateRuleSchema = patchSchema(RuleShape).superRefine(refineTriggerForModule);

const ListQuerySchema = z.object({
  module: z.string().optional(),
  triggerEvent: z.string().optional(),
  isActive: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
});

const RunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const TestSchema = z.object({
  // A sample domain-event payload to evaluate the rule against (dry-run).
  payload: z.record(z.string(), z.unknown()).default({}),
});

const VersionParamSchema = z.object({
  id: z.string().cuid(),
  version: z.coerce.number().int().min(1),
});

export async function registerAutomationRulesRoutes(
  app: FastifyInstance,
  prisma: WorkflowPrisma
): Promise<void> {
  const svc = createAutomationRulesService(prisma);

  await app.register(
    async (r) => {
      // Catalog for admin UI pickers (modules + trigger events + action types + operators)
      r.get(
        '/automation-rules/meta',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (_request, reply) => {
          return reply.send({ success: true, data: buildMetaCatalog() });
        }
      );

      // WF-DEPTH: everything a Zoho-style visual rule builder needs — modules with
      // trigger events + field lists, trigger TYPES (record_action / field_update /
      // date_time / scheduled), operators, action types, delay units, directions.
      r.get(
        '/automation-rules/builder-meta',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (_request, reply) => {
          return reply.send({ success: true, data: buildBuilderMeta() });
        }
      );

      r.get(
        '/automation-rules',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const parsed = ListQuerySchema.safeParse(request.query);
          if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const rows = await svc.list(jwt.tenantId, parsed.data);
          return reply.send({ success: true, data: rows });
        }
      );

      // ─── Builder: check, explain, preview a schedule ──────────────────────
      // These three are what the low-code builder calls while someone is typing.
      // They are pure functions over the draft — nothing is saved, nothing runs.
      const DraftSchema = z.object({
        name: z.string().optional(),
        module: z.string().optional(),
        triggerEvent: z.string().optional(),
        triggerType: z.string().optional(),
        triggerConfig: z.record(z.string(), z.unknown()).optional(),
        conditions: z.array(z.record(z.string(), z.unknown())).optional(),
        actions: z.array(z.record(z.string(), z.unknown())).optional(),
        scheduledActions: z.array(z.record(z.string(), z.unknown())).optional(),
        dateTriggers: z.array(z.record(z.string(), z.unknown())).optional(),
      });

      r.post(
        '/automation-rules/validate',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const parsed = DraftSchema.safeParse(request.body ?? {});
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const result = validateRuleDraft(parsed.data as never);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/automation-rules/describe',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const parsed = DraftSchema.safeParse(request.body ?? {});
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const result = describeRule(parsed.data as never);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/automation-rules/preview-schedule',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const parsed = z
            .object({
              triggerConfig: z.record(z.string(), z.unknown()).default({}),
              count: z.number().int().min(1).max(20).default(5),
            })
            .safeParse(request.body ?? {});
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const result = previewSchedule(parsed.data.triggerConfig, new Date(), parsed.data.count);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/automation-rules',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.CREATE) },
        async (request, reply) => {
          const parsed = CreateRuleSchema.safeParse(normalizeRuleBody(request.body));
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const row = await svc.create(jwt.tenantId, jwt.sub, parsed.data as AutomationRuleInput);
          return reply.code(201).send({ success: true, data: row });
        }
      );

      r.get(
        '/automation-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          const row = await svc.get(jwt.tenantId, id);
          return reply.send({ success: true, data: row });
        }
      );

      r.patch(
        '/automation-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const parsed = UpdateRuleSchema.safeParse(normalizeRuleBody(request.body));
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const row = await svc.update(jwt.tenantId, id, parsed.data as Partial<AutomationRuleInput>, jwt.sub);
          return reply.send({ success: true, data: row });
        }
      );

      // ─── AU-3: dry-run / test ────────────────────────────────────────────
      // Evaluate conditions against a sample payload and SIMULATE the actions
      // (resolve target URL/body/event — no side effects, no run recorded).
      r.post(
        '/automation-rules/:id/test',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const parsed = TestSchema.safeParse(request.body ?? {});
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const result = await svc.test(jwt.tenantId, id, parsed.data.payload);
          return reply.send({ success: true, data: result });
        }
      );

      // ─── AU-3: version history + rollback ────────────────────────────────
      r.get(
        '/automation-rules/:id/versions',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          const rows = await svc.listVersions(jwt.tenantId, id);
          return reply.send({ success: true, data: rows });
        }
      );

      r.get(
        '/automation-rules/:id/versions/:version',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const params = VersionParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const row = await svc.getVersion(jwt.tenantId, params.id, params.version);
          return reply.send({ success: true, data: row });
        }
      );

      r.post(
        '/automation-rules/:id/rollback/:version',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) },
        async (request, reply) => {
          const params = VersionParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const result = await svc.rollback(jwt.tenantId, params.id, params.version, jwt.sub);
          return reply.send({ success: true, data: result });
        }
      );

      r.delete(
        '/automation-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.DELETE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          const result = await svc.remove(jwt.tenantId, id);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/automation-rules/:id/toggle',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.UPDATE) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const jwt = request.user as JwtPayload;
          const row = await svc.toggle(jwt.tenantId, id);
          return reply.send({ success: true, data: row });
        }
      );

      r.get(
        '/automation-rules/:id/runs',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          const id = IdParamSchema.parse(request.params).id;
          const parsed = RunsQuerySchema.safeParse(request.query);
          if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const rows = await svc.listRuns(jwt.tenantId, id, parsed.data.limit);
          return reply.send({ success: true, data: rows });
        }
      );

      /** A run's readable log, in the rule builder's own navigation path. */
      r.get(
        '/automation-rules/:id/runs/:runId/log',
        { preHandler: requirePermission(PERMISSIONS.WORKFLOWS.READ) },
        async (request, reply) => {
          // Ids are only ever used inside tenant-scoped queries below, so a plain
          // bounded string is enough; a malformed id resolves to a 404, not a 500.
          const params = z
            .object({ id: z.string().min(1).max(64), runId: z.string().min(1).max(64) })
            .parse(request.params);
          const jwt = request.user as JwtPayload;
          const rule = await svc.get(jwt.tenantId, params.id); // tenant + ownership check
          const run = await prisma.automationRuleRun.findFirst({
            where: { id: params.runId, tenantId: jwt.tenantId, ruleId: rule.id },
          });
          if (!run) throw new NotFoundError('Run not found');
          const runLog = createRunLog(prisma as never);
          const entries = await runLog.read('automation_rule_run', run.id, 500);
          const text = renderRunLogText(
            buildHeader({
              runKind: 'automation_rule_run',
              runId: run.id,
              tenantId: jwt.tenantId,
              title: rule.name,
              status: run.status,
              trigger: (run as { triggerKind?: string }).triggerKind === 'schedule' ? 'schedule' : run.eventId,
              startedAt: run.ranAt,
              finishedAt: run.ranAt,
              extra: { Event: run.eventId, Error: run.error ?? undefined },
            }),
            entries
          );
          return reply.type('text/plain; charset=utf-8').send(text);
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
