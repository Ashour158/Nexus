import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { createOutboxService } from '../services/outbox.service.js';
import { getScopedPrisma } from '../prisma.js';

/**
 * Outbox processor poller (additive, FAIL-OPEN).
 *
 * `outboxService.processQueue(tenantId)` already knows how to send a single
 * tenant's QUEUED CommOutbox rows via SMTP/SMS and emit `email.sent` — but
 * nothing was ever calling it on a schedule, so queued emails only left the
 * building when a human hit `POST /outbox/process-queue`. This poller closes
 * that gap: on each tick it finds the distinct tenants that currently have
 * QUEUED rows and drives `processQueue` for each.
 *
 * SAFETY:
 *  - Each tick is wrapped in try/catch; a failing tick logs a warning and the
 *    poller lives to run again. It never crashes the service.
 *  - A reentrancy guard prevents overlapping ticks if one runs long.
 *  - The interval is `unref()`d so it never keeps the process alive on shutdown.
 *  - Per-tenant failures are isolated so one bad tenant can't stall the others.
 *  - Each tenant's pass runs inside that tenant's scope. `processQueue` reads
 *    through the tenant-scoped client, and with no tenant bound that client
 *    refuses rather than querying, so a pass without the binding is caught by the
 *    per-tenant try/catch and looks exactly like a tenant with nothing to send.
 *  - When SMTP is unconfigured the channel is a dev no-op, so sends succeed as
 *    no-ops and the email.sent event + Activity projection still fire.
 */

const DEFAULT_INTERVAL_MS = 30 * 1000; // every 30 seconds
const MAX_TENANTS_PER_TICK = 100;

export interface OutboxPoller {
  stop(): void;
  /** Exposed for tests/manual runs: one pass, returns rows sent across tenants. */
  runOnce(): Promise<number>;
}

async function findQueuedTenants(): Promise<string[]> {
  // The one question this poller cannot ask inside a tenant: which tenants have
  // queued rows. `nexus_active_tenants('CommOutbox')` is a SECURITY DEFINER
  // function that returns tenant ids and nothing else, on the application role,
  // so no sweeper-role client is built here at all. Every read and write after
  // this runs inside the tenant's own scope.
  const tenants = await activeTenants(rawClientOf(getScopedPrisma()), 'CommOutbox');
  return tenants.slice(0, MAX_TENANTS_PER_TICK);
}

export async function startOutboxPoller(
  outbox: ReturnType<typeof createOutboxService>,
  log: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void },
  opts: { intervalMs?: number } = {}
): Promise<OutboxPoller> {
  const intervalMs =
    opts.intervalMs ?? Number(process.env.OUTBOX_POLL_MS ?? DEFAULT_INTERVAL_MS);

  let running = false;

  const runOnce = async (): Promise<number> => {
    if (running) return 0;
    running = true;
    let sent = 0;
    try {
      const tenants = await findQueuedTenants();
      for (const tenantId of tenants) {
        try {
          // The tenant is bound for the pass, not just passed as an argument:
          // processQueue reads through the scoped client.
          const result = await runInTenantScope({ tenantId }, () => outbox.processQueue(tenantId));
          sent += result.sent;
        } catch (err) {
          log.warn({ err, tenantId }, '[outbox-poller] tenant tick failed; continuing');
        }
      }
      if (sent > 0) {
        log.info({ sent, tenants: tenants.length }, '[outbox-poller] flushed queued messages');
      }
    } catch (err) {
      log.warn({ err }, '[outbox-poller] tick failed; continuing');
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
