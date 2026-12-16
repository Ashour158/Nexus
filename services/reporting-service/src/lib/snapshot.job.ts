import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { ReportingPrisma } from '../prisma.js';

export async function takeSnapshotNow(
  prisma: ReportingPrisma,
  tenantId: string,
  pipelineId?: string
): Promise<void> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const crm = process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
  const token = process.env.INTERNAL_SERVICE_TOKEN ?? '';
  const u = new URL(`${crm}/api/v1/internal/reporting/deals`);
  u.searchParams.set('limit', '2000');
  if (pipelineId && pipelineId !== 'all') u.searchParams.set('pipelineId', pipelineId);

  const response = await fetch(u, {
    headers: {
      'x-service-token': token,
      'x-tenant-id': tenantId,
    },
  });
  if (!response.ok) return;

  const body = (await response.json()) as {
    data?: Array<{ id: string; name: string; stage: string; value: number; status?: string }>;
  };
  // Pipeline snapshots cache OPEN pipeline only. Closed value must never be
  // available for a fallback to mislabel as revenue.
  const deals = (body.data ?? []).filter(
    (deal) => deal.status !== 'WON' && deal.status !== 'LOST'
  );

  const pid = pipelineId ?? 'all';
  const stageMap = new Map<string, { dealCount: number; totalValue: number; deals: typeof deals }>();

  for (const deal of deals) {
    const stage = deal.stage ?? 'Unknown';
    const entry = stageMap.get(stage) ?? { dealCount: 0, totalValue: 0, deals: [] };
    entry.dealCount++;
    entry.totalValue += deal.value ?? 0;
    entry.deals.push(deal);
    stageMap.set(stage, entry);
  }

  const stages = Array.from(stageMap.entries()).map(([name, data]) => ({
    name,
    dealCount: data.dealCount,
    totalValue: data.totalValue,
    deals: data.deals.slice(0, 100),
  }));

  // The schema stores one snapshot row per pipeline stage (composite key
  // tenantId+pipelineId+snapshotDate+stage), so upsert each stage individually.
  for (const s of stages) {
    await prisma.pipelineSnapshot.upsert({
      where: {
        tenantId_pipelineId_snapshotDate_stage: {
          tenantId,
          pipelineId: pid,
          snapshotDate: today,
          stage: s.name,
        },
      },
      create: {
        tenantId,
        pipelineId: pid,
        snapshotDate: today,
        stage: s.name,
        dealCount: s.dealCount,
        totalValue: s.totalValue,
        dealIds: s.deals.map((d) => d.id),
      },
      update: {
        dealCount: s.dealCount,
        totalValue: s.totalValue,
        dealIds: s.deals.map((d) => d.id),
      },
    });
  }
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
  return setInterval(async () => {
    const hour = new Date().getHours();
    const minute = new Date().getMinutes();
    if (hour !== 23 || minute < 45) return;

    try {
      const tenants = await enumerateSnapshotTenantIds(prisma);
      for (const tenantId of tenants) {
        // Inside the tenant's scope: every query takeSnapshotNow makes is then policied
        // by the tenant it is snapshotting, rather than relying on the tenantId argument
        // being threaded correctly through each statement.
        await runInTenantScope({ tenantId }, () => takeSnapshotNow(prisma, tenantId)).catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
  }, INTERVAL_MS);
}
