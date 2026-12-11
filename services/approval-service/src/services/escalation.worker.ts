import type { NexusProducer } from '@nexus/kafka';
import type { PrismaClient } from '../../../../node_modules/.prisma/approval-client/index.js';
import { createCrossTenantClient } from '@nexus/service-utils/cross-tenant';
import { escalatePendingRequests } from './requests.service.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

const SWEEP_PURPOSE =
  'approval escalation sweep: find PENDING requests older than the escalation window, across all tenants, and mark them ESCALATED';

/**
 * Periodic escalation poller. Every `intervalMs` it sweeps PENDING approval
 * requests older than `APPROVAL_ESCALATION_HOURS` (default 48) and marks them
 * ESCALATED, with their still-pending steps SKIPPED.
 *
 * This is a cross-tenant sweep: it runs on the sweeper role, not on the bound
 * client, and it says so at startup. `createCrossTenantClient` verifies the
 * declared tables and columns against the database before this function returns,
 * so a missing grant stops the worker here instead of producing a sweep that
 * escalates nothing and reports nothing.
 *
 * The role's URL is per service. `SWEEPER_DATABASE_URL` for this service points at
 * this service's own database: one URL shared with another service would give this
 * sweep that service's tables too.
 *
 * Fully guarded: the sweep itself never throws (see escalatePendingRequests), and
 * the tick is wrapped so a stray error can never crash the process or stop the
 * interval.
 */
export async function startEscalationWorker(
  createClient: (url: string) => PrismaClient,
  producer: NexusProducer,
  log: LoggerLike
): Promise<{ stop: () => void }> {
  const hours = Number(process.env.APPROVAL_ESCALATION_HOURS ?? '48');
  const intervalMs = Number(process.env.APPROVAL_ESCALATION_INTERVAL_MS ?? '900000'); // 15 min

  // Disabled when hours <= 0 or non-finite config.
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    log.info({ hours, intervalMs }, 'approval escalation worker disabled by configuration');
    return { stop: () => undefined };
  }

  const sweeper = await createCrossTenantClient(createClient, {
    purpose: SWEEP_PURPOSE,
    tables: [
      { table: 'ApprovalRequest', privileges: ['SELECT', 'UPDATE'], updateColumns: ['status', 'updatedAt'] },
      { table: 'ApprovalStep', privileges: ['SELECT', 'UPDATE'], updateColumns: ['status'] },
    ],
    log,
  });

  const tick = async () => {
    try {
      const olderThan = new Date(Date.now() - hours * 60 * 60 * 1000);
      const count = await escalatePendingRequests(sweeper, producer, olderThan);
      // One audit line per sweep, whether or not it found anything: the declared
      // purpose travels with the result, so a reader of the logs can tell which
      // sweep read across tenants and why.
      log.info(
        { purpose: SWEEP_PURPOSE, escalated: count, olderThan, intervalMs },
        'approval escalation sweep completed (cross-tenant read)'
      );
    } catch (err) {
      // Never let the poller die on a DB/Kafka hiccup.
      log.error({ err }, 'approval escalation tick failed');
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // Don't keep the event loop alive solely for this timer.
  if (typeof timer.unref === 'function') timer.unref();

  log.info({ intervalMs, hours }, 'approval escalation worker started (sweeper role verified)');

  return { stop: () => clearInterval(timer) };
}
