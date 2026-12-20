import { rawClientOf, runInTenantScope, type UnscopedClient } from '@nexus/service-utils';
import { activeTenants } from '@nexus/service-utils/prisma-tenant';
import type { CrmPrisma } from '../prisma.js';
import { NexusProducer, TOPICS } from '@nexus/kafka';

// Stage entry is maintained by the database so every write path, including bulk
// changes, starts a new stay. Queue the event atomically with marking that stay.
export const OUTBOX_MUTATION_PUBLISHES = [{ topic: TOPICS.DEALS, eventType: 'deal.rotten' }] as const;
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // hourly
const MAX_DEALS_PER_TICK = 500;


export interface RottenDealsPoller {
  stop(): void;
  /** Exposed for tests: one tenant's detection pass, returning the rotten count. */
  runOnce(tenantId: string): Promise<number>;
  /** Exposed for tests: one full pass over every tenant that has deals. */
  sweep(): Promise<number>;
}

async function detectRottenDeals(prisma: CrmPrisma, tenantId: string): Promise<number> {
  // Apply stage thresholds before the batch limit. Concurrent workers skip
  // claimed rows, and a rejected outbox insert rolls back the entire claim.
  return prisma.$executeRaw`
    WITH due AS (
      SELECT d.id, s."rottenDays"
      FROM "Deal" d JOIN "Stage" s ON s.id = d."stageId" AND s."tenantId" = d."tenantId"
      WHERE d."tenantId" = ${tenantId} AND d.status = 'OPEN'
        AND d."deletedAt" IS NULL AND d."rottenAlertedAt" IS NULL
        AND s."deletedAt" IS NULL AND s."rottenDays" > 0
        AND d."stageEnteredAt" <= (now() AT TIME ZONE 'UTC') - s."rottenDays" * interval '1 day'
      ORDER BY d."stageEnteredAt", d.id LIMIT ${MAX_DEALS_PER_TICK}
      FOR UPDATE OF d SKIP LOCKED
    ), claimed AS (
      UPDATE "Deal" d SET "rottenAlertedAt" = now() AT TIME ZONE 'UTC'
      FROM due WHERE d.id = due.id AND d."tenantId" = ${tenantId}
      RETURNING d.id, d."tenantId", d."ownerId", d."accountId", d."stageId",
                d."stageEnteredAt", d."rottenAlertedAt", due."rottenDays"
    )
    INSERT INTO "OutboxMessage" (
      id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt"
    )
    SELECT gen_random_uuid()::text, ${TOPICS.DEALS}, "tenantId", id, 'deal.rotten',
      jsonb_build_object('eventType', 'deal.rotten', 'tenantId', "tenantId", 'source', 'crm-service'),
      jsonb_build_object('dealId', id, 'ownerId', "ownerId", 'accountId', "accountId",
        'stageId', "stageId", 'rottenDays', "rottenDays",
        'idleDays', floor(extract(epoch FROM ("rottenAlertedAt" - "stageEnteredAt")) / 86400),
        'detectedAt', "rottenAlertedAt" AT TIME ZONE 'UTC'),
      'PENDING', now(), now()
    FROM claimed
  `;
}

/**
 * Starts the rotten-deal poller. Returns a handle to stop it. The poller is
 * guarded so a failure to start (or any tick failure) can never break the
 * service — callers should treat a thrown start as non-fatal.
 */
export function startRottenDealsPoller(
  prisma: CrmPrisma,
  _producer: NexusProducer,
  opts: { intervalMs?: number; pinClient?: UnscopedClient<object> } = {}
): RottenDealsPoller {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;

  const runOnce = async (tenantId: string): Promise<number> => {
    try {
      return await detectRottenDeals(prisma, tenantId);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[rotten-deals] detection tick failed for tenant ${tenantId}; continuing`, err);
      return 0;
    }
  };

  /**
   * One pass, tenant by tenant.
   *
   * This used to be `runCrossTenant(...)`, which silenced the wrapper but not the
   * database: with no tenant bound, `nexus_current_tenant()` is NULL, every
   * `tenant_isolation` policy matches nothing, and the sweep returned zero deals
   * without raising - a healthy-looking no-op. The tenant list comes from
   * `nexus_active_tenants('Deal')` (ids only, the one deliberate cross-tenant
   * read), and each tenant's scan runs inside its own binding.
   */
  const sweep = async (): Promise<number> => {
    // The raw client, not the scoped one: nexus_active_tenants is the deliberate
    // cross-tenant read, and the scoped client would refuse to run outside a scope.
    const tenants = await activeTenants(rawClientOf(opts.pinClient ?? (prisma as object)), 'Deal');
    let touched = 0;
    for (const tenantId of tenants) {
      touched += await runInTenantScope({ tenantId }, () => runOnce(tenantId));
    }
    return touched;
  };

  const timer = setInterval(() => {
    // A rejection here is unhandled, and an unhandled rejection is fatal on Node 20:
    // `sweep()` begins with the cross-tenant read, so one missing table or one lock
    // timeout would restart the service instead of skipping a minute.
    void sweep().catch((err) => {
      // eslint-disable-next-line no-console
      console.warn('[rotten-deals] sweep failed; continuing', err);
    });
  }, intervalMs);
  // Do not keep the event loop alive.
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    runOnce,
    sweep,
  };
}
