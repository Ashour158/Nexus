/**
 * CommandCenter journey progression engine + scheduler.
 *
 * A JourneyEnrollment advances step-by-step through its journey's ordered steps.
 * WAIT steps park the enrollment (`resumeAt`); a guarded scheduler picks up due
 * enrollments and advances them. Everything is idempotent + fail-open: a failing
 * step marks the single enrollment FAILED and the scheduler keeps running.
 *
 * Reuse:
 *   - Step side-effects run through the shared workflow node handlers
 *     (see journey-steps.ts → handleActionNode / handleEmailNode / …).
 *   - The scheduler mirrors the idempotent claim + guard pattern of
 *     schedule-trigger.ts / the paused-resume poller in index.ts:
 *     setInterval + unref + reentrancy guard + env-configurable tick, and an
 *     atomic `updateMany` claim so no enrollment is advanced twice.
 */
import type { NexusProducer } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import type { ExecutionContext } from '../engine/types.js';
import {
  executeJourneyStep,
  evaluateRuleSet,
  parseSteps,
  type JourneyStep,
} from '../engine/journey-steps.js';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';

const JOURNEY_TOPIC = 'nexus.automation.workflows';

type Logger = {
  warn: (obj: unknown, msg?: string) => void;
  info?: (obj: unknown, msg?: string) => void;
};

// Max steps advanced in a single scheduler pass for one enrollment, so a badly
// linked journey (loop of instantaneous steps) cannot spin forever in one tick.
const MAX_STEPS_PER_PASS = 50;

function stepMap(steps: JourneyStep[]): Map<string, JourneyStep> {
  return new Map(steps.map((s) => [s.id, s]));
}

async function emit(
  producer: NexusProducer,
  type: string,
  tenantId: string,
  payload: Record<string, unknown>
): Promise<void> {
  try {
    await producer.publish(JOURNEY_TOPIC, { type, tenantId, payload });
  } catch {
    // Event emission is best-effort — never let it fail progression.
  }
}

/**
 * Advance a single ACTIVE enrollment as far as it can go right now (until it
 * hits a WAIT, completes/exits, or fails). Idempotent: the caller claims the
 * enrollment (resumeAt) before invoking this; each step transition is persisted.
 */
export async function advanceEnrollment(
  prisma: WorkflowPrisma,
  producer: NexusProducer,
  enrollmentId: string,
  logger: Logger,
  claim?:Date
): Promise<void> {
  const enrollment = await prisma.commandJourneyEnrollment.findUnique({
    where: { id: enrollmentId },
    include: { journey: true },
  });
  if (!enrollment || enrollment.status !== 'ACTIVE') return;

  const journey = enrollment.journey;
  // A journey that is no longer ACTIVE stops progressing its enrollments.
  if (journey.status !== 'ACTIVE') return;

  const steps = parseSteps(journey.steps);
  const byId = stepMap(steps);
  const context = (enrollment.context ?? {}) as Record<string, unknown>;

  const chain=context._workflowChain as {depth?:number;rootEventId?:string}|undefined;
  const exec: ExecutionContext = {
    causationDepth:Number.isSafeInteger(chain?.depth) && Number(chain?.depth)>=0 ? chain?.depth : 0,
    rootEventId:typeof chain?.rootEventId==='string'?chain.rootEventId:undefined,
    tenantId: enrollment.tenantId,
    producer,
    executionId: enrollment.id, // reuse enrollment id as the correlation id
    workflowId: journey.id,
    triggerPayload: context,
    currentNodeId: enrollment.currentStepId ?? null,
  };

  let currentStepId: string | null = enrollment.currentStepId ?? (enrollment.lastStepAt ? null : steps[0]?.id ?? null);

  try {
    if (!steps.length) throw new Error('This journey has no steps');
    // Early-exit: exitCriteria is evaluated before every step.
    for (let i = 0; i < MAX_STEPS_PER_PASS; i++) {
      if (!currentStepId) {
        await complete(prisma, producer, enrollment.id, enrollment.tenantId, journey.id, 'COMPLETED',claim);
        return;
      }

      const exit = journey.exitCriteria as {conditions?:unknown}|null;
      if (Array.isArray(exit?.conditions) && exit.conditions.length && evaluateRuleSet(exit, context)) {
        await complete(prisma, producer, enrollment.id, enrollment.tenantId, journey.id, 'EXITED',claim);
        return;
      }

      const step = byId.get(currentStepId);
      if (!step) throw new Error('Journey step is missing');

      // Recheck ownership and active status before every side effect. Keep a due time
      // throughout intermediate transitions so a process exit cannot strand the record.
      if (claim) {
        const nextLease=new Date(Math.max(Date.now()+120000,claim.getTime()+1));
        const renewed=await prisma.commandJourneyEnrollment.updateMany({
          where:{id:enrollment.id,tenantId:enrollment.tenantId,status:'ACTIVE',resumeAt:claim,journey:{status:'ACTIVE'}},
          data:{resumeAt:nextLease},
        });
        if(!renewed.count)return;
        claim=nextLease;
      }
      exec.currentNodeId = currentStepId;
      const result = await executeJourneyStep(step, context, exec);
      if (result.output?.skipped) throw new Error(String(result.output.reason || 'Journey action skipped'));

      await emit(producer, 'journey.step', enrollment.tenantId, {
        journeyId: journey.id,
        enrollmentId: enrollment.id,
        entityType: enrollment.entityType,
        entityId: enrollment.entityId,
        stepId: step.id,
        stepType: step.type,
        output: result.output ?? {},
      });

      // WAIT — park the enrollment until resumeAt, pointing at the next step.
      if (result.resumeAt) {
        await prisma.commandJourneyEnrollment.update({
          where: { id: enrollment.id, tenantId: enrollment.tenantId, status:'ACTIVE', ...(claim && {resumeAt:claim}) },
          data: {
            currentStepId: result.nextStepId ?? null,
            resumeAt: result.resumeAt,
            lastStepAt: new Date(),
          },
        });
        return;
      }

      // Terminal step (GOAL/EXIT).
      if (result.terminal) {
        await complete(
          prisma,
          producer,
          enrollment.id,
          enrollment.tenantId,
          journey.id,
          result.terminal,claim
        );
        return;
      }

      const nextStepId = result.nextStepId ?? null;
      await prisma.commandJourneyEnrollment.update({
        where: { id: enrollment.id,tenantId:enrollment.tenantId,status:'ACTIVE',...(claim && {resumeAt:claim}) },
        data: { currentStepId: nextStepId, lastStepAt: new Date(), resumeAt: claim??new Date() },
      });

      if (!nextStepId) {
        await complete(prisma, producer, enrollment.id, enrollment.tenantId, journey.id, 'COMPLETED',claim);
        return;
      }
      currentStepId = nextStepId;
    }

    // Hit the per-pass cap — leave it ACTIVE with resumeAt=now so the next tick
    // continues it, rather than looping forever in this call.
    await prisma.commandJourneyEnrollment.update({
      where: { id: enrollment.id,tenantId:enrollment.tenantId,status:'ACTIVE',...(claim && {resumeAt:claim}) },
      data: { resumeAt: new Date(), lastStepAt: new Date() },
    });
  } catch (err) {
    // Fail-open: mark just this enrollment FAILED; never crash the scheduler.
    logger.warn({ err, enrollmentId: enrollment.id }, 'Journey enrollment step failed');
    const failed=await prisma.commandJourneyEnrollment
      .updateMany({
        where: { id: enrollment.id,tenantId:enrollment.tenantId,status:'ACTIVE',...(claim && {resumeAt:claim}) },
        data: {
          status: 'FAILED',
          error: err instanceof Error ? err.message : String(err),
          resumeAt: null,
        },
      })
      .catch(() => undefined);
    if(!failed?.count)return;
    await emit(producer, 'journey.failed', enrollment.tenantId, {
      journeyId: journey.id,
      enrollmentId: enrollment.id,
      entityType: enrollment.entityType,
      entityId: enrollment.entityId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function complete(
  prisma: WorkflowPrisma,
  producer: NexusProducer,
  enrollmentId: string,
  tenantId: string,
  journeyId: string,
  status: 'COMPLETED' | 'EXITED',claim?:Date
): Promise<void> {
  const updated = await prisma.commandJourneyEnrollment.updateMany({
    where: { id: enrollmentId, tenantId, status: 'ACTIVE', ...(claim && {resumeAt:claim}) },
    data: { status, currentStepId: null, resumeAt: null, lastStepAt: new Date() },
  });
  if (updated.count === 0) return; // already terminal — no duplicate event
  await emit(producer, 'journey.completed', tenantId, {
    journeyId,
    enrollmentId,
    status,
  });
}

/**
 * Scheduler: advance ACTIVE enrollments whose `resumeAt` is due.
 *
 * Mirrors schedule-trigger.ts:
 *   - setInterval + .unref() so the timer never keeps the process alive.
 *   - Reentrancy guard skips a tick if the previous one is still running.
 *   - Whole tick body try/caught; a transient failure just logs.
 *   - Each due enrollment is atomically CLAIMED (updateMany that pushes resumeAt
 *     forward) so only one tick / process instance advances it — no double-run.
 *   - The timer has no request context, so the tick builds one per tenant:
 *     nexus_active_tenants() names the tenants with enrollments (ids only), and each
 *     tenant's due enrollments are claimed and advanced inside that tenant's scope.
 *     Without it every query here runs unbound on the scoped client and matches nothing.
 */
export function startJourneyScheduler(
  prisma: WorkflowPrisma,
  producer: NexusProducer,
  logger: Logger,
  intervalMs = Number(process.env.JOURNEY_SCHEDULE_TICK_MS ?? '30000')
): NodeJS.Timeout {
  const tickMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 30_000;
  const batchSize = Number(process.env.JOURNEY_SCHEDULE_BATCH ?? '50');
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const tenants = await activeTenants(rawClientOf(prisma), 'CommandJourneyEnrollment');

      for (const tenantId of tenants) {
        await runInTenantScope({ tenantId }, async () => {
          const due = await prisma.commandJourneyEnrollment.findMany({
            where: {
              tenantId,
              status: 'ACTIVE',
              journey: { status:'ACTIVE' },
              OR:[{resumeAt:{lte:now}},{resumeAt:null}],
            },
            orderBy: [{resumeAt:'asc'},{id:'asc'}],
            select: { id: true, resumeAt: true },
            take: Number.isSafeInteger(batchSize) && batchSize>0 ? Math.min(batchSize,500):50,
          });

          for (const e of due) {
            const lease=new Date(Date.now()+120000);
            const claim = await prisma.commandJourneyEnrollment.updateMany({
              where: { id:e.id,tenantId,status:'ACTIVE',journey:{status:'ACTIVE'},resumeAt:e.resumeAt },
              data:{resumeAt:lease},
            });
            if (!claim.count)continue;
            try {
              await advanceEnrollment(prisma,producer,e.id,logger,lease);
            } catch (err) {
              logger.warn({err,enrollmentId:e.id},'Journey advance failed');
            }
          }
        });
      }
    } catch (err) {
      logger.warn({ err }, 'Journey scheduler tick failed');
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
