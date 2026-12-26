import { rawClientOf, runInTenantScope, type UnscopedClient } from '@nexus/service-utils';
import { activeTenants } from '@nexus/service-utils/prisma-tenant';
import type { CrmPrisma } from '../prisma.js';

export function mondayUtc(observedAt: Date) {
  const start = new Date(observedAt);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  return start;
}

export async function captureWeek(db: CrmPrisma, tenantId: string) {
  let after = '';
  let count = 0;
  for (;;) {
    const observedAt = new Date();
    const weekStart = mondayUtc(observedAt);
    const rows = await db.deal.findMany({
      where: {
        tenantId, deletedAt: null, isWorkspaceSample: false,
        ...(after ? { id: { gt: after } } : {}),
        OR: [{ status: { in: ['OPEN','DORMANT'] } }, { actualCloseDate: { gte: weekStart } }],
      },
      select: {
        id: true, ownerId: true, amount: true, currency: true, probability: true, status: true,
        expectedCloseDate: true, stageId: true, stage: { select: { name: true } },
      },
      orderBy: { id: 'asc' }, take: 250,
    });
    if (!rows.length) return count;
    const saved = await db.dealWeeklySnapshot.createMany({
      data: rows.map(({id, stage, ownerId, ...fields}) => ({
        ownerAtCapture: ownerId,
        ...fields, tenantId, dealId: id, stageName: stage.name, weekStart, observedAt,
      })),
      skipDuplicates: true, // first observed value wins across restarts and replicas
    });
    count += saved.count;
    if (rows.length < 250) return count;
    after = rows[rows.length - 1]!.id;
  }
}

export function weeklySampler(db: CrmPrisma, raw: UnscopedClient<object>) {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const tenants = await activeTenants(rawClientOf(raw), 'Deal');
      for (const tenantId of tenants) {
        try {
          await runInTenantScope({ tenantId }, () => captureWeek(db, tenantId));
        } catch (error) {
          console.warn('[weekly-pipeline] tenant snapshot failed', {tenantId,error});
        }
      }
    } catch (error) {
      console.warn('[weekly-pipeline] tenant discovery failed', error);
    } finally { running = false; }
  }
  const timer = setInterval(() => void tick(), 6 * 60 * 60 * 1000);
  timer.unref();
  const initial = setTimeout(() => void tick(), 60_000);
  initial.unref();
  return () => { clearInterval(timer); clearTimeout(initial); };
}
