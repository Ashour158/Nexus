import { z } from 'zod';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { ReportingPrisma } from '../prisma.js';

export async function takeSnapshotNow(
  prisma: ReportingPrisma,
  tenantId: string,
  pipelineId?: string
): Promise<void> {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);

  const crm = process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
  const token = process.env.INTERNAL_SERVICE_TOKEN ?? '';
  const u = new URL(`${crm}/api/v1/internal/reporting/deals`);
  u.searchParams.set('snapshot', 'true');
  if (pipelineId && pipelineId !== 'all') u.searchParams.set('pipelineId', pipelineId);

  const response = await fetch(u, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      'x-service-token': token,
      'x-tenant-id': tenantId,
    },
  });
  if (!response.ok) throw new Error('Snapshot source returned HTTP ' + response.status);

  const { snapshot } = z.object({
    success: z.literal(true),
    snapshot: z.array(z.object({
      stage: z.string(), currency: z.string().min(1), dealCount: z.number().int().positive(),
      totalValue: z.string().regex(/^-?\d+(\.\d{1,2})?$/), dealIds: z.array(z.string()).max(100),
    })),
  }).parse(await response.json());
  if (new Set(snapshot.map(s => s.currency)).size > 1) {
    throw new Error('Mixed currencies cannot be combined into one pipeline snapshot');
  }

  const pid = pipelineId ?? 'all';
  const lock = JSON.stringify(['pipeline', tenantId, pid, today]);
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
    // A retry can have fewer open stages, including none. Replace the day
    // atomically so readers never see stale stages or a partial snapshot.
    await tx.pipelineSnapshot.deleteMany({ where: { tenantId, pipelineId: pid, snapshotDate: today } });
    for (const { stage, dealCount, totalValue, dealIds } of snapshot) {
      await tx.pipelineSnapshot.create({
        data: { tenantId, pipelineId: pid, snapshotDate: today, stage, dealCount, totalValue, dealIds },
      });
    }
  });
}

/**
 * Enumerate the tenants that should receive a nightly pipeline snapshot.
 *
 * Any tenant with ANY reporting artifact (saved or definition report, schedule,
 * dashboard, BI report, or a prior snapshot) is a live tenant whose pipeline we
 * snapshot. `PIPELINE_SNAPSHOT_TENANT_IDS`, when set, is merged in as an additional
 * allow-list rather than the sole source.
 *
 * The list comes from `nexus_active_tenants()`, one table at a time: a SECURITY
 * DEFINER function that returns tenant ids and nothing else, on the application role.
 * It used to be six `findMany({ distinct: ['tenantId'] })` scans on the plain client,
 * which read every row of every one of those tables to answer a question about which
 * tenants exist. The rows it returned were only ids, so the scan leaked nothing - but
 * it was the same unconstrained read the schedule runner had, and the next person to
 * add a column to that select would have carried data across the boundary with it.
 */
export async function enumerateSnapshotTenantIds(prisma: ReportingPrisma): Promise<string[]> {
  const ids = new Set<string>();

  for (const id of process.env.PIPELINE_SNAPSHOT_TENANT_IDS?.split(',').map((s) => s.trim()) ?? []) {
    if (id) ids.add(id);
  }

  // One tagged-template call per table, ids only. rawClientOf recovers the raw client
  // from whichever one this was handed: the tenant list is the one read that cannot run
  // inside a tenant, and the scoped client refuses it by design.
  const raw = rawClientOf(prisma);
  const tables = [
    'SavedReport',
    'ReportDefinition',
    'ReportSchedule',
    'Dashboard',
    'BiSavedReport',
    'PipelineSnapshot',
  ];
  for (const table of tables) {
    for (const tenantId of await activeTenants(raw, table)) ids.add(tenantId);
  }

  return Array.from(ids);
}

export function startSnapshotScheduler(prisma: ReportingPrisma): NodeJS.Timeout {
  const INTERVAL_MS = 60 * 1000;
  let running = false;
  let lastSuccess = '';
  return setInterval(async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    if (running || day === lastSuccess || now.getUTCHours() !== 23 || now.getUTCMinutes() < 45) return;
    running = true;

    try {
      const tenants = await enumerateSnapshotTenantIds(prisma);
      let failed = false;
      for (const tenantId of tenants) {
        // Inside the tenant's scope: every query takeSnapshotNow makes is then policied
        // by the tenant it is snapshotting, rather than relying on the tenantId argument
        // being threaded correctly through each statement.
        await runInTenantScope({ tenantId }, () => takeSnapshotNow(prisma, tenantId)).catch((error) => {
          console.warn('Pipeline snapshot failed', { tenantId, error });
          failed = true;
        });
      }
      if (!failed) lastSuccess = day;
    } catch (err) {
      console.warn('Snapshot tenant enumeration failed', err);
    } finally {
      running = false;
    }
  }, INTERVAL_MS);
}
