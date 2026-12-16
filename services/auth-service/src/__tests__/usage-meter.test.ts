import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTenantScopedClient, runInTenantScope, EntitlementGuard } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/auth-client/index.js';
import type { AuthPrisma } from '../prisma.js';
import { usageService } from '../services/usage.service.js';

const app = process.env.AUTH_TEST_ISOLATION_APP_DATABASE_URL;
const owner = process.env.AUTH_TEST_ISOLATION_DATABASE_URL;
describe.skipIf(!app || !owner)('isolated tenant usage ledger', () => {
  const client = new PrismaClient({ datasources: { db: { url: app || 'postgresql://localhost/unused' } } });
  const admin = new PrismaClient({ datasources: { db: { url: owner || 'postgresql://localhost/unused' } } });
  const meter = usageService(createTenantScopedClient(client) as unknown as AuthPrisma);
  const tenantId = randomUUID();
  afterAll(async () => {
    await admin.usageClaim.deleteMany({ where: { tenantId } });
    await admin.usageCounter.deleteMany({ where: { tenantId } });
    await admin.tenantEntitlement.deleteMany({ where: { tenantId } });
    await client.$disconnect(); await admin.$disconnect();
  });
  it('serializes reservations, releases capacity, warns on soft overage and isolates other tenants', async () => {
    const guard = new EntitlementGuard((tenant, command) => meter.apply(tenant, command));
    await runInTenantScope({ tenantId }, async () => {
      await expect(guard.check(tenantId, 'custom_modules', 'contacts')).rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
      await meter.provision(tenantId, { plan: 'fixture', enabled: true, limits: {
        custom_modules: { limit: 1, mode: 'hard' }, workflow_runs: { limit: 1, mode: 'soft' },
        whatsapp_conversations: { limit: 2, mode: 'hard' },
      } });
      const pair = await Promise.allSettled(['a', 'b'].map(k => guard.check(tenantId, 'custom_modules', k)));
      expect(pair.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      const winner = pair[0]?.status === 'fulfilled' ? 'a' : 'b';
      expect(await guard.check(tenantId, 'custom_modules', winner)).toMatchObject({ replay: true, used: 1 });
      expect(await guard.check(tenantId, 'custom_modules', winner, 'release')).toMatchObject({ used: 0 });
      const workflow = { operation: 'reserve', metric: 'workflow_runs' } as const;
      const now = new Date('2026-11-30T23:59:00Z');
      const next = new Date('2026-12-01T00:00:00Z');
      for (const k of ['1', '2']) {
        expect(await meter.apply(tenantId, { ...workflow, key: k.repeat(64) }, now)).toMatchObject({ allowed: true, warning: k === '2' });
      }
      expect(await meter.apply(tenantId, { ...workflow, key: '3'.repeat(64) }, next)).toMatchObject({ used: 1 });
      const msg = { operation: 'reserve', metric: 'whatsapp_conversations', key: 'c'.repeat(64) } as const;
      expect((await meter.apply(tenantId, msg, now)).replay).toBe(false);
      expect((await meter.apply(tenantId, msg, next)).replay).toBe(true);
      expect((await meter.apply(tenantId, msg, new Date(+now + 86400000))).replay).toBe(false);
    });
    const other = randomUUID();
    await runInTenantScope({ tenantId: other }, async () => {
      expect(await meter.summary(other)).toMatchObject({ plan: null, counters: [] });
    });
  }, 30000);
});
