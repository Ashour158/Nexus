import type { NexusProducer } from '@nexus/kafka';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import { getPrisma } from '../prisma.js';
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
 * It is a tenant walk, not a cross-tenant client. A sweep cannot ask "which
 * tenants have stale requests" through the scoped client, because a worker has no
 * tenant bound and the policy would match nothing and report success; so it asks
 * that one question through `nexus_active_tenants('ApprovalRequest')`, a SECURITY
 * DEFINER function that returns tenant ids and nothing else, on the application
 * role's raw client. Every read and write that follows runs inside that tenant's
 * scope through the tenant-scoped client, so the update cannot reach another
 * tenant's steps and cannot silently match zero rows either.
 *
 * It used to run on a sweeper-role client built with createCrossTenantClient and
 * hand it to the escalation body, which then wrote many rows with no tenant
 * predicate. That is deleted rather than narrowed: the enumeration is the only
 * cross-tenant question this sweep has, and the function answers it.
 *
 * Fully guarded: the sweep itself never throws (see escalatePendingRequests), and
 * the tick is wrapped so a stray error can never crash the process or stop the
 * interval.
 */
export async function startEscalationWorker(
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

  const tick = async () => {
    try {
      const olderThan = new Date(Date.now() - hours * 60 * 60 * 1000);
      // The raw client behind the scoped one: nexus_active_tenants runs with no
      // tenant bound, and the scoped client refuses that on purpose.
      const tenants = await activeTenants(rawClientOf(getPrisma()), 'ApprovalRequest');
      let count = 0;
      for (const tenantId of tenants) {
        count += await runInTenantScope({ tenantId }, () =>
          escalatePendingRequests(getPrisma(), producer, olderThan, log)
        );
      }
      // One audit line per sweep, whether or not it found anything: the declared
      // purpose travels with the result, so a reader of the logs can tell which
      // sweep enumerated tenants and why.
      log.info(
        { purpose: SWEEP_PURPOSE, escalated: count, tenants: tenants.length, olderThan, intervalMs },
        'approval escalation sweep completed (tenant walk)'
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

  log.info({ intervalMs, hours }, 'approval escalation worker started (tenant walk)');

  return { stop: () => clearInterval(timer) };
}
