import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/incentive-client/index.js';
import { createBadgesService } from '../services/badges.service.js';

const url = process.env.NEXUS_TEST_INCENTIVE_APP_DATABASE_URL;
it.skipIf(!url)('seeds and awards system badges independently under tenant row security', async () => {
  const client = new PrismaClient({ datasources: { db: { url: url! } } });
  const scoped = createTenantScopedClient(client);
  const service = createBadgesService(scoped);
  const a = randomUUID(), b = randomUUID(), user = randomUUID();
  const list = (tenantId: string) => runInTenantScope({ tenantId }, () => service.getMyBadges(tenantId, user));
  const award = (tenantId: string) => runInTenantScope({ tenantId }, () =>
    service.checkAndAward(tenantId, user, 'DEALS_WON_COUNT', 1));
  try {
    await Promise.all([list(a), list(b), list(a)]);
    await award(a);
    await award(a);
    const left = await list(a), right = await list(b);
    expect(left).toHaveLength(8);
    expect(right).toHaveLength(8);
    const first = left.find(row => row.key === 'first_deal')!;
    const other = right.find(row => row.key === 'first_deal')!;
    expect(first.id).not.toBe(other.id);
    expect(first.awardedTo).toHaveLength(1);
    expect(other.awardedTo).toHaveLength(0);
    await award(b);
    expect((await list(b)).find(row => row.key === 'first_deal')?.awardedTo).toHaveLength(1);
    await runInTenantScope({ tenantId: b }, async () => {
      expect(await scoped.badge.findFirst({ where: { id: first.id } })).toBeNull();
    });
  } finally {
    for (const tenantId of [a, b]) {
      await runInTenantScope({ tenantId }, async () => {
        await scoped.badgeAward.deleteMany({ where: { tenantId } });
        await scoped.badge.deleteMany({ where: { tenantId } });
      });
    }
    await client.$disconnect();
  }
});
