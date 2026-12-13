import { createCrossTenantClient } from '@nexus/service-utils/cross-tenant';
import type { PrismaClient } from '../../../../node_modules/.prisma/comm-client/index.js';
import type { createSequencesService } from '../services/sequences.service.js';

/**
 * Sequence-step poller (additive, FAIL-OPEN).
 *
 * `sequencesService.processSequenceQueue(tenantId)` already knows how to advance
 * a single tenant's ACTIVE enrollments through their due steps — but nothing was
 * ever calling it on a schedule, so enrolled contacts never actually progressed
 * unless a human hit `POST /sequences/process-queue`. This poller closes that
 * gap: on each tick it finds the distinct tenants that currently have due
 * enrollments and drives `processSequenceQueue` for each.
 *
 * SAFETY:
 *  - Each tick is wrapped in try/catch; a failing tick logs a warning and the
 *    poller lives to run again. It never crashes the service.
 *  - A reentrancy guard prevents overlapping ticks if one runs long.
 *  - The interval is `unref()`d so it never keeps the process alive on shutdown.
 *  - Per-tenant failures are isolated so one bad tenant can't stall the others.
 */

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes
const MAX_TENANTS_PER_TICK = 100;

export interface SequencePoller {
  stop(): void;
  /** Exposed for tests/manual runs: one pass, returns emails sent across tenants. */
  runOnce(): Promise<number>;
}

const SWEEP_PURPOSE = 'sequence-step advance sweep spans all tenants';

async function findDueTenants(prisma: any): Promise<string[]> {
  // The sweeper client: `nexus_sweeper` with a permissive policy on
  // SequenceEnrollment only, declared below and granted by
  // infrastructure/postgres/migrations/20261212000010_sweeper_table_grants.sql.
  //
  // `orderBy` is not decoration: Prisma rejects `take` on a groupBy without it,
  // and this call had neither while the accessor's type was loose enough to
  // accept it. The type change in this branch surfaced it; the query would have
  // been refused by the ORM the moment anything checked.
  const rows = await prisma.sequenceEnrollment.groupBy({
    by: ['tenantId'],
    where: { status: 'ACTIVE', nextSendAt: { lte: new Date() } },
    _count: { _all: true },
    orderBy: { tenantId: 'asc' },
    take: MAX_TENANTS_PER_TICK,
  });
  return rows.map((r: { tenantId: string }) => r.tenantId);
}

export async function startSequencePoller(
  createClient: () => PrismaClient,
  sequences: ReturnType<typeof createSequencesService>,
  log: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void },
  opts: { intervalMs?: number } = {}
): Promise<SequencePoller> {
  const sweeper = await createCrossTenantClient(createClient, {
    purpose: SWEEP_PURPOSE,
    tables: [{ table: 'SequenceEnrollment', privileges: ['SELECT'] }],
  });
  const intervalMs =
    opts.intervalMs ?? Number(process.env.SEQUENCE_POLL_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);

  let running = false;

  const runOnce = async (): Promise<number> => {
    if (running) return 0;
    running = true;
    let sent = 0;
    try {
      const tenants = await findDueTenants(sweeper);
      for (const tenantId of tenants) {
        try {
          sent += await sequences.processSequenceQueue(tenantId);
        } catch (err) {
          log.warn({ err, tenantId }, '[sequence-poller] tenant tick failed; continuing');
        }
      }
      if (sent > 0) {
        log.info({ sent, tenants: tenants.length }, '[sequence-poller] advanced sequence steps');
      }
    } catch (err) {
      log.warn({ err }, '[sequence-poller] tick failed; continuing');
    } finally {
      running = false;
    }
    return sent;
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    runOnce,
  };
}
