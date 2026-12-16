import { Decimal } from 'decimal.js';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { IncentivePrisma } from '../prisma.js';

export function createContestsService(prisma: IncentivePrisma) {
  return {
    async listContests(tenantId: string) {
      return prisma.contest.findMany({
        where: { tenantId, isActive: true },
        include: { _count: { select: { entries: true } } },
        orderBy: { endDate: 'asc' },
      });
    },
    async createContest(tenantId: string, input: { name: string; description?: string; metric: 'DEALS_WON_COUNT' | 'DEALS_WON_REVENUE' | 'ACTIVITIES_COMPLETED' | 'LEADS_CONVERTED' | 'NEW_LOGOS'; targetValue?: string | number; startDate: string; endDate: string; prizeDescription?: string }) {
      return prisma.contest.create({
        data: {
          tenantId,
          name: input.name,
          description: input.description ?? null,
          metric: input.metric,
          targetValue: input.targetValue === undefined ? null : new Decimal(input.targetValue).toFixed(2),
          startDate: new Date(input.startDate),
          endDate: new Date(input.endDate),
          prizeDescription: input.prizeDescription ?? null,
        },
      });
    },
    async getLeaderboard(tenantId: string, contestId: string) {
      return prisma.contestEntry.findMany({
        where: { tenantId, contestId },
        orderBy: [{ rank: 'asc' }, { currentValue: 'desc' }],
      });
    },
    /**
     * Event-driven update: for every active, in-window contest in this tenant
     * whose `metric` matches, upsert the owner's entry and add `delta` to its
     * currentValue, then recompute ranks within each affected contest.
     *
     * Tenant-scoped and idempotent-friendly at the row level (increment is
     * atomic). Returns the number of contest entries touched.
     */
    async applyEvent(
      tenantId: string,
      metric: 'DEALS_WON_COUNT' | 'DEALS_WON_REVENUE' | 'ACTIVITIES_COMPLETED' | 'LEADS_CONVERTED' | 'NEW_LOGOS',
      ownerId: string,
      delta: number,
    ): Promise<number> {
      if (!ownerId || !(delta > 0)) return 0;
      const now = new Date();
      const contests = await prisma.contest.findMany({
        take: 500,
        where: { tenantId, metric, isActive: true, startDate: { lte: now }, endDate: { gte: now } },
      });
      for (const contest of contests) {
        await prisma.contestEntry.upsert({
          where: { contestId_ownerId: { contestId: contest.id, ownerId } },
          update: { currentValue: { increment: new Decimal(delta).toFixed(2) } },
          create: { contestId: contest.id, tenantId, ownerId, currentValue: new Decimal(delta).toFixed(2) },
        });
        await this.updateLeaderboard(tenantId, contest.id);
      }
      return contests.length;
    },
    async updateLeaderboard(tenantId: string, contestId: string) {
      const contest = await prisma.contest.findFirst({ where: { tenantId, id: contestId } });
      if (!contest) return null;
      const rows = await prisma.contestEntry.findMany({
    take: 500, where: { tenantId, contestId }, orderBy: { currentValue: 'desc' } });
      let rank = 1;
      for (const row of rows) {
        await prisma.contestEntry.update({ where: { id: row.id }, data: { rank } });
        rank += 1;
      }
      return this.getLeaderboard(tenantId, contestId);
    },
    /**
     * Periodic leaderboard rank refresh, for events the Kafka path missed.
     *
     * This ran prisma.contest.findMany on the tenant-scoped client with no tenant bound,
     * from a timer, with no catch: the scoped client refuses that query, so every 30
     * minutes it threw into an unhandled rejection and the rank refresh never ran. The
     * worker was dead from the day the client was scoped and nothing said so - the
     * try/catch in index.ts covers starting the timer, not what the timer does.
     *
     * It now asks nexus_active_tenants('Contest') which tenants have an active contest
     * and refreshes each tenant's leaderboards inside that tenant's scope.
     */
    startContestWorker() {
      const timer = setInterval(() => {
        void (async () => {
          try {
            const raw = rawClientOf(prisma);
            for (const tenantId of await activeTenants(raw, 'Contest')) {
              await runInTenantScope({ tenantId }, async () => {
                const contests = await prisma.contest.findMany({
                  take: 500,
                  where: { tenantId, isActive: true, endDate: { gte: new Date() } },
                });
                for (const contest of contests) {
                  await this.updateLeaderboard(tenantId, contest.id);
                }
              });
            }
          } catch (err) {
            // A failed refresh must not become an unhandled rejection: this is the
            // fallback path, and it should be able to say it failed.
            console.error('periodic contest worker tick failed:', err);
          }
        })();
      }, 30 * 60 * 1000);
      return () => clearInterval(timer);
    },
  };
}
