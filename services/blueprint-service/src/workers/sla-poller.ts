import { createCrossTenantClient } from '@nexus/service-utils/cross-tenant';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import type { PrismaClient } from '../../../../node_modules/.prisma/blueprint-client/index.js';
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
 * (`slaDueAt`) has elapsed while still un-breached, ACROSS ALL TENANTS. It builds
 * its client with `createCrossTenantClient`: this is a global background sweep,
 * not a request, so there is no tenant in AsyncLocalStorage, and the accessor is
 * the one place in the codebase that says so out loud. Every read/write is still
 * pinned with an explicit `tenantId` taken from the row itself.
 *
 * Construction happens HERE, not in `index.ts`, and the base client arrives as a
 * parameter. That keeps the number of places a cross-tenant client is created at
 * one per sweep, which the gate's A7 check enforces.
 *
 * The role behind `SWEEPER_DATABASE_URL` can read every tenant's rows in this
 * database. That URL is per service, pointing at this service's own database: a
 * single shared sweeper URL across services would turn one compromised sweep into
 * a fleet-wide read.
 *
 * For each breach it: marks the row breached (idempotent via `updateMany` guarded
 * on `slaBreached: false`), emits `blueprint.sla.breached`, and runs the owning
 * transition's `escalationConfig`. Everything is guarded so a single bad row can
 * never stop the loop.
 */
/**
 * What one sweep did, which has to distinguish three things a bare count cannot.
 *
 * A sweep that found nothing to do, a sweep that breached records, and a sweep
 * that could not check because its own writes were refused are three different
 * facts about the same night. Returning `breached` alone made the third
 * indistinguishable from the first, and this sweep runs once a minute against a
 * role whose grants are the whole control: a lost grant would have produced a
 * clean-looking zero forever.
 */
export interface SlaSweepResult {
  /** Rows the sweep read as due. */
  scanned: number;
  /** Rows it actually marked breached and emitted an event for. */
  breached: number;
  /** Rows it could not check or could not write. Non-zero means the sweep is broken. */
  failed: number;
}

export interface SlaPoller {
  stop: () => void;
  /** Run one sweep immediately (also used by tests). */
  runOnce: () => Promise<SlaSweepResult>;
}

const SWEEP_PURPOSE =
  'blueprint SLA breach scan: find un-breached records whose slaDueAt has elapsed, across all tenants';

export async function startSlaPoller(
  createClient: (url: string) => PrismaClient,
  producer: NexusProducer,
  log: LoggerLike,
  opts: { intervalMs?: number; batchSize?: number } = {}
): Promise<SlaPoller> {
  const intervalMs = opts.intervalMs ?? Number(process.env.BLUEPRINT_SLA_POLL_MS ?? 60_000);
  const batchSize = opts.batchSize ?? 100;
  let running = false;

  const sweeper = await createCrossTenantClient(createClient, {
    purpose: SWEEP_PURPOSE,
    tables: [
      { table: 'BlueprintRecordState', privileges: ['SELECT'], updateColumns: ['slaBreached', 'slaBreachedAt', 'updatedAt'] },
      { table: 'BlueprintTransition', privileges: ['SELECT'] },
    ],
  });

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
    const claim = await sweeper.blueprintRecordState.updateMany({
      where: { id: row.id, tenantId: row.tenantId, slaBreached: false },
      data: { slaBreached: true, slaBreachedAt: new Date() },
    });
    if (claim.count === 0) return false;

    const transition = row.slaTransitionId
      ? await sweeper.blueprintTransition.findFirst({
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

  async function runOnce(): Promise<SlaSweepResult> {
    const due = await sweeper.blueprintRecordState.findMany({
      where: { slaBreached: false, slaDueAt: { not: null, lte: new Date() } },
      take: batchSize,
      orderBy: { slaDueAt: 'asc' },
    });
    let breached = 0;
    let failed = 0;
    for (const row of due) {
      try {
        if (await processRow(row)) breached++;
      } catch (err) {
        // Counted, not just logged. A row that could not be checked is the
        // difference between "no breaches" and "I could not look", and the caller
        // has to be able to tell them apart without reading the log.
        failed += 1;
        log.error({ err, id: row.id }, 'blueprint SLA row could not be processed');
      }
    }
    return { scanned: due.length, breached, failed };
  }

  async function tick(): Promise<void> {
    if (running) return; // never overlap sweeps
    running = true;
    try {
      const result = await runOnce();
      // One line per sweep carrying the declared purpose, so a reader can tell
      // which cross-tenant read happened and why. The level carries the meaning:
      // a sweep that could not check its records is an error even though it
      // completed, and a sweep that found nothing is not.
      if (result.failed > 0) {
        log.error(
          { purpose: SWEEP_PURPOSE, ...result, intervalMs },
          'blueprint SLA sweep could not check every record it read (cross-tenant read)'
        );
      } else {
        log.info(
          { purpose: SWEEP_PURPOSE, ...result, intervalMs },
          'blueprint SLA sweep completed (cross-tenant read)'
        );
      }
    } catch (err) {
      // The sweep could not even read its records. That is louder than a failed
      // row, because it means the role or the connection is gone.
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
