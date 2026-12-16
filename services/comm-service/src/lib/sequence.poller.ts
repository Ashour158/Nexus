import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { createSequencesService } from '../services/sequences.service.js';
import { getScopedPrisma } from '../prisma.js';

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
 *  - Each tenant's pass runs inside that tenant's scope. `processSequenceQueue`
 *    reads through the tenant-scoped client, and with no tenant bound that client
 *    refuses rather than querying, so a pass without the binding is caught by the
 *    per-tenant try/catch and looks exactly like a tenant with nothing due.
 */

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes
const MAX_TENANTS_PER_TICK = 100;

export interface SequencePoller {
  stop(): void;
  /** Exposed for tests/manual runs: one pass, returns emails sent across tenants. */
  runOnce(): Promise<number>;
}

async function findDueTenants(): Promise<string[]> {
  // The one question this poller cannot ask inside a tenant: which tenants have
  // enrollments due. `nexus_active_tenants('SequenceEnrollment')` is a SECURITY
  // DEFINER function that returns tenant ids and nothing else, on the application
  // role, so no sweeper-role client is built here at all. Every read and write
  // after this runs inside the tenant's own scope.
  //
  // The old groupBy also carried `take: MAX_TENANTS_PER_TICK`; the function has no
  // limit, so the cap is applied here.
  const tenants = await activeTenants(rawClientOf(getScopedPrisma()), 'SequenceEnrollment');
  return tenants.slice(0, MAX_TENANTS_PER_TICK);
}

export async function startSequencePoller(
  sequences: ReturnType<typeof createSequencesService>,
  log: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void },
  opts: { intervalMs?: number } = {}
): Promise<SequencePoller> {
  const intervalMs =
    opts.intervalMs ?? Number(process.env.SEQUENCE_POLL_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);

  let running = false;

  const runOnce = async (): Promise<number> => {
    if (running) return 0;
    running = true;
    let sent = 0;
    try {
      const tenants = await findDueTenants();
      for (const tenantId of tenants) {
        try {
          // The tenant is bound for the pass, not just passed as an argument:
          // processSequenceQueue reads through the scoped client.
          sent += await runInTenantScope({ tenantId }, () => sequences.processSequenceQueue(tenantId));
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
