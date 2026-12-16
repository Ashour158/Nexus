import { rawClientOf, runInTenantScope, type UnscopedClient } from '@nexus/service-utils';
import { activeTenants } from '@nexus/service-utils/prisma-tenant';
import type { PlanningPrisma } from '../prisma.js';
import { createForecastRollupService } from '../services/forecast-rollup.service.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/**
 * Daily forecast-snapshot poller.
 *
 * Periodically captures a point-in-time {@link ForecastSnapshot} for every owner
 * aggregate + each team (per-period), so the forecast TREND over a quarter can
 * be reconstructed. Runs cross-tenant with NO tenant ALS (explicit tenantId
 * scoping governs isolation), and is idempotent per UTC day (unique constraint),
 * so multiple ticks in the same day simply re-write the same rows.
 *
 * Fully fail-open: a snapshot error only warns; it never crashes the service.
 */
export function startForecastSnapshotPoller(
  prisma: PlanningPrisma,
  log: LoggerLike,
  opts: { rawPrisma?: UnscopedClient<object> } = {}
): { stop: () => void } {
  const rollup = createForecastRollupService(prisma);
  const intervalMs = Number(process.env.FORECAST_SNAPSHOT_INTERVAL_MS ?? 24 * 60 * 60 * 1000);
  // Small startup delay so a snapshot lands shortly after boot without blocking it.
  const startupDelayMs = Number(process.env.FORECAST_SNAPSHOT_STARTUP_MS ?? 30_000);

  /**
   * One snapshot pass, tenant by tenant. The old `runCrossTenant` wrapper silenced
   * the wrapper and not the database: unbound, `nexus_current_tenant()` is NULL,
   * every `tenant_isolation` policy matches nothing, and the daily snapshot captured
   * zero rows while reporting success. `nexus_active_tenants('ForecastAggregate')`
   * supplies the ids, and each tenant's snapshot runs inside its own binding.
   */
  const tick = async (): Promise<void> => {
    try {
      // The raw client: nexus_active_tenants is the deliberate cross-tenant read, and the
      // scoped client refuses to run outside a tenant scope.
      const tenants = await activeTenants(rawClientOf(opts.rawPrisma ?? (prisma as object)), 'ForecastAggregate');
      let owners = 0;
      let teams = 0;
      for (const tenantId of tenants) {
        const res = await runInTenantScope({ tenantId }, () => rollup.snapshotAll(new Date(), tenantId));
        owners += res.owners;
        teams += res.teams;
      }
      log.info(
        `planning-service forecast snapshot captured (${owners} owner + ${teams} team rows across ${tenants.length} tenant(s))`
      );
    } catch (err) {
      log.warn('planning-service forecast snapshot tick failed (suppressed)', err);
    }
  };

  const startupTimer = setTimeout(() => {
    void tick();
  }, startupDelayMs);
  const interval = setInterval(() => {
    void tick();
  }, Math.max(60_000, intervalMs));
  // Do not keep the event loop alive solely for the poller.
  if (typeof interval.unref === 'function') interval.unref();
  if (typeof startupTimer.unref === 'function') startupTimer.unref();

  return {
    stop: () => {
      clearTimeout(startupTimer);
      clearInterval(interval);
    },
  };
}
