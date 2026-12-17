import type { Prisma } from '../../../../node_modules/.prisma/incentive-client/index.js';
import type { IncentivePrisma } from '../prisma.js';

const SYSTEM_BADGES = [
  ['first_deal', 'Won first deal', 'Closed the first deal', '🏆', { metric: 'DEALS_WON_COUNT', operator: 'gte', value: 1 }],
  ['deal_10', 'Won 10 deals total', 'Closed ten deals', '⭐', { metric: 'DEALS_WON_COUNT', operator: 'gte', value: 10 }],
  ['big_deal', 'Big Deal', 'Won a deal over $100k', '💰', { metric: 'DEALS_WON_REVENUE', operator: 'gte', value: 100000 }],
  ['speed_demon', 'Speed Demon', 'Closed a deal in under 7 days', '⚡', { metric: 'DEAL_CYCLE_DAYS', operator: 'lte', value: 7 }],
  ['activity_streak', 'Activity Streak', 'Logged activities 5 days in a row', '🔥', { metric: 'ACTIVITY_STREAK', operator: 'gte', value: 5 }],
  ['top_prospector', 'Top Prospector', 'Created 20 leads in a month', '🎯', { metric: 'LEADS_CREATED', operator: 'gte', value: 20 }],
  ['converter', 'Converter', 'Converted 10 leads', '🔄', { metric: 'LEADS_CONVERTED', operator: 'gte', value: 10 }],
  ['quota_crusher', 'Quota Crusher', 'Reached 150% of quota', '🚀', { metric: 'QUOTA_ATTAINMENT', operator: 'gte', value: 150 }],
] as const;

function passes(condition: { operator?: unknown; value?: unknown }, value: number): boolean {
  const target = Number(condition.value ?? 0);
  return condition.operator === 'lte' ? value <= target : value >= target;
}

// Keys are globally unique in storage. Keep the public badge codes stable
// while allowing the application role to seed only the current tenant.
export function publicBadgeKey(badge: { key: string; tenantId: string | null }) {
  const prefix = 'system:' + badge.tenantId + ':';
  if (!badge.tenantId || !badge.key.startsWith(prefix)) return badge.key;
  const code = badge.key.slice(prefix.length);
  return SYSTEM_BADGES.some(([key]) => key === code) ? code : badge.key;
}

export function createBadgesService(prisma: IncentivePrisma) {
  async function ensureBadges(tenantId: string) {
    const storageKey = (key: string) => 'system:' + tenantId + ':' + key;
    const existing = await prisma.badge.findMany({
      where: {
        OR: [{ tenantId: null }, { tenantId }],
        key: { in: SYSTEM_BADGES.flatMap(([key]) => [key, storageKey(key)]) },
      },
      select: { key: true, tenantId: true },
    });
    // Keep any existing shared catalog and its award IDs when it is visible.
    const keys = new Set(existing.map(publicBadgeKey));
    const missing = SYSTEM_BADGES.filter(([key]) => !keys.has(key));
    if (!missing.length) return;
    await prisma.badge.createMany({
      data: missing.map(([key, name, description, icon, condition]) => ({
        tenantId, key: storageKey(key), name, description, icon,
        condition: condition as Prisma.InputJsonValue,
      })),
      skipDuplicates: true,
    });
  }

  return {
    async listBadges(tenantId: string) {
      await ensureBadges(tenantId);
      const rows = await prisma.badge.findMany({
        where: { OR: [{ tenantId: null }, { tenantId }] },
        include: { awardedTo: { where: { tenantId } } },
        orderBy: { name: 'asc' },
      });
      return rows.map(row => ({ ...row, key: publicBadgeKey(row) }));
    },
    async getMyBadges(tenantId: string, ownerId: string) {
      await ensureBadges(tenantId);
      const rows = await prisma.badge.findMany({
        where: { OR: [{ tenantId: null }, { tenantId }] },
        include: { awardedTo: { where: { tenantId, ownerId } } },
        orderBy: { name: 'asc' },
      });
      return rows.map(row => ({ ...row, key: publicBadgeKey(row) }));
    },
    async checkAndAward(tenantId: string, ownerId: string, metric: string, value: number) {
      await ensureBadges(tenantId);
      const badges = await prisma.badge.findMany({
        take: 500, where: { OR: [{ tenantId: null }, { tenantId }] },
      });
      const awarded = [];
      for (const badge of badges) {
        const condition = badge.condition as { metric?: string; operator?: string; value?: number };
        if (condition.metric !== metric || !passes(condition, value)) continue;
        const award = await prisma.badgeAward.upsert({
          where: { badgeId_tenantId_ownerId: { badgeId: badge.id, tenantId, ownerId } },
          update: {},
          create: { badgeId: badge.id, tenantId, ownerId },
        });
        awarded.push(award);
      }
      return awarded;
    },
  };
}
