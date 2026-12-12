import { runInTenantScope } from '@nexus/service-utils';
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
 * Previously this only read `PIPELINE_SNAPSHOT_TENANT_IDS` (empty by default),
 * which meant no snapshots were ever taken and the outage fallback returned $0
 * for every tenant. We now discover tenants dynamically from the reporting
 * DB — any tenant that has ANY reporting artifact (saved/definition report,
 * schedule, dashboard, BI report, or a prior snapshot) is a live tenant whose
 * pipeline we should snapshot. The env var, when set, is merged in as an
 * additional allow-list rather than the sole source.
 */
export async function enumerateSnapshotTenantIds(sweep: ReportingPrisma): Promise<string[]> {
  const ids = new Set<string>();

  for (const id of process.env.PIPELINE_SNAPSHOT_TENANT_IDS?.split(',').map((s) => s.trim()) ?? []) {
    if (id) ids.add(id);
  }

  // Which tenants have reporting data at all is a cross-tenant question: a cron
  // worker has no tenant bound, and read as the application role the six scans
  // below returned 0 rows under RLS - so the set came back empty, the loop took no
  // snapshot for anyone, and the `catch` in the scheduler swallowed it. The ids now
  // come from nexus_active_tenants(), which is SECURITY DEFINER, pinned to
  // pg_catalog, and returns tenant ids and nothing else.
  const rows = await sweep.$queryRaw<Array<{ tenant_id: string }>>`
    SELECT tenant_id FROM nexus_active_tenants()
  `;
  for (const row of rows) if (row.tenant_id) ids.add(row.tenant_id);

  return Array.from(ids);
}

export function startSnapshotScheduler(prisma: ReportingPrisma, sweep: ReportingPrisma): NodeJS.Timeout {
  const INTERVAL_MS = 60 * 1000;
  return setInterval(async () => {
    const hour = new Date().getHours();
    const minute = new Date().getMinutes();
    if (hour !== 23 || minute < 45) return;

    try {
      const tenants = await enumerateSnapshotTenantIds(sweep);
      for (const tenantId of tenants) {
        // Each snapshot is taken inside its own tenant, on the scoped client: the
        // sweeper reads ids and never writes.
        await runInTenantScope({ tenantId }, () => takeSnapshotNow(prisma, tenantId)).catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
  }, INTERVAL_MS);
}
