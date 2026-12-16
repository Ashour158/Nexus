import type { NexusProducer } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import { createAutomationRulesService, type AutomationRulesService } from './automation-rules.service.js';
import { nextRunAtFor, readScheduleConfig } from './rule-schedule.js';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';

/**
 * Recurring-schedule rule scheduler.
 *
 * Rules with `triggerType: 'schedule'` are not driven by Kafka: something has to
 * notice that their time has come. This poller does that, and it is deliberately
 * built so a wrong tick cannot cause a wrong run:
 *
 *   - `nextRunAt` is a real column. Firing is claimed with a conditional
 *     `updateMany` on the value we read, so overlapping ticks, a restart, or two
 *     replicas can never fire the same occurrence twice.
 *   - The run itself is idempotent per (rule, scheduled instant), because the run
 *     row's `eventId` is derived from that instant.
 *   - A rule whose cron never fires (30 February) is left un-armed and reported
 *     once, instead of being retried every tick forever.
 *   - A tick never throws: one bad rule cannot stop the others, and the poller
 *     cannot crash the service.
 */

export interface ScheduleTickResult {
  seeded: number;
  fired: number;
  failed: number;
  skipped: number;
}

type Logger = { warn: (obj: unknown, msg?: string) => void; info?: (obj: unknown, msg?: string) => void };

export interface ScheduleTickDeps {
  prisma: WorkflowPrisma;
  rules: Pick<AutomationRulesService, 'runScheduledFiring'>;
  logger?: Logger;
  now?: Date;
  /**
   * Bind this pass to one tenant. The poller always sets it: a timer has no request
   * context, so the tick walks tenants and runs one pass inside each tenant's scope.
   * Left unset only by unit tests that drive `runScheduleTick` with a fake client.
   */
  tenantId?: string;
}

/** Arm `nextRunAt` for schedule rules that do not have one yet. */
async function seedScheduleRules(deps: ScheduleTickDeps, now: Date): Promise<number> {
  const { prisma } = deps;
  const unarmed = await prisma.automationRule.findMany({
    where: {
      ...(deps.tenantId ? { tenantId: deps.tenantId } : {}),
      triggerType: 'schedule',
      isActive: true,
      nextRunAt: null,
    },
    select: { id: true, triggerConfig: true },
    take: 200,
  });
  let seeded = 0;
  for (const rule of unarmed) {
    const parsed = readScheduleConfig(rule.triggerConfig);
    if (!parsed.ok) {
      deps.logger?.warn({ ruleId: rule.id, error: parsed.error }, 'Schedule rule has no usable schedule; not armed');
      continue;
    }
    const next = nextRunAtFor(parsed.schedule, now);
    if (!next) {
      deps.logger?.warn({ ruleId: rule.id }, 'Schedule never fires; not armed');
      continue;
    }
    // Claim the arming: only set nextRunAt if it is still null.
    const claim = await prisma.automationRule.updateMany({
      where: { id: rule.id, nextRunAt: null },
      data: { nextRunAt: next },
    });
    seeded += claim.count;
  }
  return seeded;
}

/**
 * One scheduler pass. Exported so tests can drive it with a fixed clock instead
 * of waiting for a timer.
 */
export async function runScheduleTick(deps: ScheduleTickDeps): Promise<ScheduleTickResult> {
  const now = deps.now ?? new Date();
  const result: ScheduleTickResult = { seeded: 0, fired: 0, failed: 0, skipped: 0 };

  try {
    result.seeded = await seedScheduleRules(deps, now);
  } catch (err) {
    deps.logger?.warn({ err }, 'Seeding schedule rules failed');
  }

  let due: Array<{ id: string; tenantId: string; triggerConfig: unknown; nextRunAt: Date | null; isActive: boolean }>;
  try {
    due = await deps.prisma.automationRule.findMany({
      where: {
        ...(deps.tenantId ? { tenantId: deps.tenantId } : {}),
        triggerType: 'schedule',
        isActive: true,
        nextRunAt: { lte: now },
      },
      select: { id: true, tenantId: true, triggerConfig: true, nextRunAt: true, isActive: true },
      take: 100,
    });
  } catch (err) {
    deps.logger?.warn({ err }, 'Loading due schedule rules failed');
    return result;
  }

  for (const rule of due) {
    const parsed = readScheduleConfig(rule.triggerConfig);
    if (!parsed.ok || !rule.nextRunAt) {
      result.skipped++;
      continue;
    }
    const upcoming = nextRunAtFor(parsed.schedule, now);
    if (!upcoming) {
      result.skipped++;
      deps.logger?.warn({ ruleId: rule.id }, 'Schedule no longer produces a fire time; skipping');
      continue;
    }

    // Read the occurrence BEFORE claiming it: the claim advances nextRunAt, and the
    // run we fire has to be the occurrence we actually claimed.
    const scheduledFor = rule.nextRunAt;

    // Claim this occurrence. Whoever wins advances nextRunAt; everyone else sees
    // count 0 and leaves it alone.
    let claim: { count: number };
    try {
      claim = await deps.prisma.automationRule.updateMany({
        where: { id: rule.id, nextRunAt: scheduledFor },
        data: { nextRunAt: upcoming, lastRunAt: now },
      });
    } catch (err) {
      deps.logger?.warn({ err, ruleId: rule.id }, 'Claiming a scheduled occurrence failed');
      continue;
    }
    if (claim.count === 0) {
      result.skipped++;
      continue;
    }

    try {
      const outcome = await deps.rules.runScheduledFiring(rule.tenantId, rule.id, scheduledFor);
      if (outcome.fired) result.fired++;
      else result.skipped++;
    } catch (err) {
      result.failed++;
      deps.logger?.warn({ err, ruleId: rule.id }, 'Scheduled rule firing failed');
    }
  }

  return result;
}

/**
 * Start the poller. Returns the interval handle (unref'd so it never holds the
 * process open on shutdown). A reentrancy guard skips a tick while the previous
 * one is still running.
 */
export function startRuleScheduler(
  prisma: WorkflowPrisma,
  producer: NexusProducer,
  logger: Logger,
  intervalMs = Number(process.env.WORKFLOW_RULE_SCHEDULE_TICK_MS ?? '30000')
): NodeJS.Timeout {
  const rules = createAutomationRulesService(prisma, producer, { logger });
  const tickMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 30_000;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // One pass per tenant, inside that tenant's scope. The enumeration is ids only;
      // an unbound pass on the scoped client would match nothing and look healthy.
      const tenants = await activeTenants(rawClientOf(prisma), 'AutomationRule');
      for (const tenantId of tenants) {
        const result = await runInTenantScope({ tenantId }, () =>
          runScheduleTick({ prisma, rules, logger, tenantId })
        );
        if (result.fired > 0 || result.failed > 0) {
          logger.info?.({ ...result, tenantId }, 'Scheduled rules processed');
        }
      }
    } catch (err) {
      logger.warn({ err }, 'Rule scheduler tick failed');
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
