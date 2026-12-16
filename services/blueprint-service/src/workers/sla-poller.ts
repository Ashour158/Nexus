import { activeTenants, runInTenantScope } from '@nexus/service-utils';
import { SweepRun, type SweepOutcome } from '@nexus/service-utils/sweep-result';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import type { PrismaClient } from '../../../../node_modules/.prisma/blueprint-client/index.js';
import type { BlueprintPrisma } from '../prisma.js';
import {
  executeEscalation,
  type TransitionActionContext,
} from '../services/transition-actions.service.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/**
 * SLA breach poller.
 *
 * Every `intervalMs` it scans `BlueprintRecordState` for records whose SLA clock
 * (`slaDueAt`) has elapsed while still un-breached, across all tenants.
 *
 * It asks `nexus_active_tenants('BlueprintRecordState')` which tenants have work
 * and then does every read and write inside that tenant's scope through the
 * tenant-scoped client, so the policies decide what it can see. The one question a
 * worker cannot ask inside a tenant - which tenants have anything due - is answered
 * by a SECURITY DEFINER function that returns tenant ids and nothing else.
 *
 * This is the last sweep to make that move. It used to build a client on the
 * nexus_sweeper role with `createCrossTenantClient` and read `SELECT DISTINCT
 * tenantId` through it; that role now has no callers and the helper is gone.
 *
 * Batch size is per tenant, not per sweep: each tenant gets up to `batchSize` rows
 * per tick, so one large tenant cannot starve the others. A smaller per-tenant
 * limit is the answer if a tick ever measures heavy; a fleet-wide read is not.
 *
 * For each breach it: marks the row breached (idempotent via `updateMany` guarded
 * on `slaBreached: false`), emits `blueprint.sla.breached`, and runs the owning
 * transition's `escalationConfig`. Everything is guarded so a single bad row can
 * never stop the loop.
 */
/** The shared sweep outcome. See packages/service-utils/src/sweep-result.ts. */
export type SlaSweepResult = SweepOutcome;

export interface SlaPoller {
  stop: () => void;
  /** Run one sweep immediately (also used by tests). */
  runOnce: () => Promise<SweepOutcome>;
}

const SWEEP_PURPOSE =
  'blueprint SLA breach scan: find un-breached records whose slaDueAt has elapsed, across all tenants';

export async function startSlaPoller(
  prisma: BlueprintPrisma,
  raw: PrismaClient,
  producer: NexusProducer,
  log: LoggerLike,
  opts: { intervalMs?: number; batchSize?: number } = {}
): Promise<SlaPoller> {
  const intervalMs = opts.intervalMs ?? Number(process.env.BLUEPRINT_SLA_POLL_MS ?? 60_000);
  const batchSize = opts.batchSize ?? 100;
  let running = false;

  // `raw` is the unscoped application-role client, passed in rather than built here.
  // It is used for exactly two things: the tenant list, which no tenant-scoped client
  // can answer, and the capability probe, which asks what the role may do rather than
  // what one tenant's rows are.

  async function processRow(row: {
    id: string;
    tenantId: string;
    module: string;
    recordId: string;
    playbookId: string;
    currentStageId: string;
    slaTransitionId: string | null;
    slaDueAt: Date | null;
  }): Promise<boolean> {
    // Claim the breach atomically: only the update that flips `slaBreached`
    // false→true proceeds, so concurrent sweeps can't double-fire escalations.
    const claim = await prisma.blueprintRecordState.updateMany({
      where: { id: row.id, tenantId: row.tenantId, slaBreached: false },
      data: { slaBreached: true, slaBreachedAt: new Date() },
    });
    if (claim.count === 0) return false;

    const transition = row.slaTransitionId
      ? await prisma.blueprintTransition.findFirst({
          where: { id: row.slaTransitionId, tenantId: row.tenantId },
        })
      : null;

    const ctx: TransitionActionContext = {
      tenantId: row.tenantId,
      module: row.module,
      recordId: row.recordId,
      fromStageId: row.currentStageId,
      toStageId: row.currentStageId,
      transitionId: row.slaTransitionId ?? '',
    };

    try {
      await producer.publish(TOPICS.BLUEPRINT, {
        type: 'blueprint.sla.breached',
        tenantId: row.tenantId,
        payload: {
          module: row.module,
          recordId: row.recordId,
          playbookId: row.playbookId,
          stageId: row.currentStageId,
          transitionId: row.slaTransitionId,
          slaDueAt: row.slaDueAt ? row.slaDueAt.toISOString() : null,
          breachedAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      log.warn({ err, id: row.id }, 'blueprint.sla.breached publish failed');
    }

    if (transition?.escalationConfig) {
      try {
        await executeEscalation(transition.escalationConfig, ctx, producer, log);
      } catch (err) {
        log.error({ err, id: row.id }, 'blueprint SLA escalation error (suppressed)');
      }
    }
    return true;
  }

  /** Rows this sweep could not process, with the tenant each belongs to. A
   *  DEGRADED sweep that can say WHICH tenant's data it could not check publishes
   *  one event per tenant; the fleet-wide version this replaced could not name a
   *  tenant at all, and an audit event with an invented tenant is a lie in the
   *  trail. Reset at the start of every run so a previous run's failures cannot
   *  be attributed to this one. */
  let rowFailures: Array<{ tenantId: string; recordId: string; reason: string }> = [];

  async function runOnce(): Promise<SweepOutcome> {
    rowFailures = [];
    const run = SweepRun.begin(`tenant walk:nexus_active_tenants (${SWEEP_PURPOSE})`);

    // Prove reach BEFORE reading. A sweep that cannot demonstrate it may write its
    // own claim has not demonstrated that no record is overdue, and those two
    // states are the whole reason this mechanism exists. The subject is the
    // application role now: the sweep runs as the service, not as a sweeper role,
    // so the grants it needs are the ones every request already depends on.
    const capability = await raw.$queryRawUnsafe<Array<{ can_read: boolean; can_write: boolean }>>(
      `SELECT has_table_privilege(current_user, format('%I', $1), 'SELECT') AS can_read,
              has_column_privilege(current_user, format('%I', $1), $2, 'UPDATE') AS can_write`,
      'BlueprintRecordState',
      'slaBreached'
    );
    const caps = Array.isArray(capability) ? capability[0] : undefined;
    run.require(
      'SELECT on BlueprintRecordState',
      caps?.can_read === true,
      'the application role cannot read the table it sweeps'
    );
    run.require(
      'UPDATE on BlueprintRecordState.slaBreached',
      caps?.can_write === true,
      'the application role cannot write the column its claim sets, so an overdue record would stay unmarked'
    );

    // Which tenants have anything due. The one question this worker cannot ask
    // inside a tenant, answered by a function that returns tenant ids and nothing
    // else, on the application role.
    const tenants = await activeTenants(raw, 'BlueprintRecordState');

    for (const tenantId of tenants) {
      // Per tenant, not per sweep: a tenant with a thousand overdue records takes
      // its own batch and the rest still get theirs on this tick.
      await runInTenantScope({ tenantId }, async () => {
        const due = await prisma.blueprintRecordState.findMany({
          where: { slaBreached: false, slaDueAt: { not: null, lte: new Date() } },
          take: batchSize,
          orderBy: { slaDueAt: 'asc' },
        });
        run.read(due.length);

        for (const row of due) {
          try {
            if (await processRow(row)) run.finding();
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            rowFailures.push({ tenantId, recordId: row.id, reason });
            run.failure(1, `record ${row.id} could not be processed: ${reason}`);
            log.error({ err, id: row.id, tenantId }, 'blueprint SLA row could not be processed');
          }
        }
      });
    }
    return run.finish();
  }

  async function tick(): Promise<void> {
    if (running) return; // never overlap sweeps
    running = true;
    try {
      const outcome = await runOnce();
      // The level follows the status the sweep derived, not a judgement made here.
      // DEGRADED means it could not see, and "I could not see" is a finding: it is
      // published the way a breach is, so it reaches a queue rather than a log file.
      if (outcome.status === 'DEGRADED') {
        log.error(
          { purpose: SWEEP_PURPOSE, outcome },
          'blueprint SLA sweep is DEGRADED: it could not check what it read'
        );
        // Emit per tenant. A fleet-wide DEGRADED event has no single tenant, and
        // neither inventing one nor widening the event type to allow a tenantless
        // audit record is acceptable: the first puts a lie inside the trail, the
        // second weakens the invariant that every audit event belongs to a tenant.
        // A tenant whose data could not be checked gets its own event, which is
        // also what that tenant's administrator needs to see.
        const byTenant = new Map<string, { recordIds: string[]; reasons: string[] }>();
        for (const failure of rowFailures) {
          const bucket = byTenant.get(failure.tenantId) ?? { recordIds: [], reasons: [] };
          bucket.recordIds.push(failure.recordId);
          bucket.reasons.push(failure.reason);
          byTenant.set(failure.tenantId, bucket);
        }
        if (byTenant.size === 0) {
          // The sweep could not attribute its blindness to any tenant: the failure
          // is in its own capabilities, not in a tenant's data. Named here rather
          // than absorbed into a tenant-shaped event.
          log.error(
            {
              purpose: SWEEP_PURPOSE,
              failedCapabilities: outcome.capabilities.filter((c) => !c.ok).map((c) => c.name),
              detail: outcome.detail ?? null,
            },
            'blueprint SLA sweep is DEGRADED and cannot attribute the failure to a tenant: it could not read or write at all, so there is no tenant whose data was left unchecked. Nothing published.'
          );
        }
        for (const [tenantId, bucket] of byTenant) {
          try {
            await producer.publish(TOPICS.BLUEPRINT, {
              type: 'blueprint.sweep.degraded',
              tenantId,
              payload: {
                sweep: 'blueprint.sla',
                purpose: SWEEP_PURPOSE,
                status: outcome.status,
                read: outcome.read,
                findings: outcome.findings,
                failures: outcome.failures,
                detail: outcome.detail ?? null,
                failedCapabilities: outcome.capabilities.filter((c) => !c.ok).map((c) => c.name),
                uncheckedRecordIds: bucket.recordIds,
                reasons: bucket.reasons,
                at: new Date().toISOString(),
              },
            });
          } catch (err) {
            log.error({ err, tenantId }, 'blueprint SLA sweep could not publish its degraded event for a tenant');
          }
        }
      } else {
        log.info(
          { purpose: SWEEP_PURPOSE, status: outcome.status, read: outcome.read, findings: outcome.findings, intervalMs },
          'blueprint SLA sweep completed (tenant walk)'
        );
      }
    } catch (err) {
      // The sweep could not even run. Louder than a failed row: the role or the
      // connection is gone rather than one record being bad.
      log.error({ err }, 'blueprint SLA poller could not run its sweep');
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // Do not keep the event loop alive solely for the poller.
  if (typeof timer.unref === 'function') timer.unref();

  log.info({ intervalMs }, 'blueprint SLA poller started');

  return {
    stop: () => clearInterval(timer),
    runOnce,
  };
}
