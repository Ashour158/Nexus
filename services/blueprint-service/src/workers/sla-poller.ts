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
export interface SlaPoller {
  stop: () => void;
  /** Run one sweep immediately (also used by tests). Returns rows breached. */
  runOnce: () => Promise<number>;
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
      { table: 'BlueprintRecordState', privileges: ['SELECT', 'UPDATE'], updateColumns: ['slaBreached', 'slaBreachedAt', 'updatedAt'] },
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

  async function runOnce(): Promise<number> {
    const due = await sweeper.blueprintRecordState.findMany({
      where: { slaBreached: false, slaDueAt: { not: null, lte: new Date() } },
      take: batchSize,
      orderBy: { slaDueAt: 'asc' },
    });
    let breached = 0;
    for (const row of due) {
      try {
        if (await processRow(row)) breached++;
      } catch (err) {
        log.error({ err, id: row.id }, 'blueprint SLA row processing error (suppressed)');
      }
    }
    // One audit line per sweep, whether or not it found anything: the declared
    // purpose travels with the result, so a reader of the logs can tell which
    // sweep read across tenants and why.
    log.info(
      { purpose: SWEEP_PURPOSE, scanned: due.length, breached, intervalMs },
      'blueprint SLA sweep completed (cross-tenant read)'
    );
    return breached;
  }

  async function tick(): Promise<void> {
    if (running) return; // never overlap sweeps
    running = true;
    try {
      await runOnce();
    } catch (err) {
      log.error({ err }, 'blueprint SLA poller sweep error (suppressed)');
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
