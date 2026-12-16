import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { registerDealsRoutes } from './deals.routes.js';

vi.mock('@nexus/cache', () => ({
  getSharedCache: () => ({ cacheAside: async (_key: string, load: () => Promise<unknown>) => load() }),
}));

const url = process.env.QA_CRM_DATABASE_URL;
describe.skipIf(!url)('sales dashboard HTTP snapshot on a QA database', () => {
  it('includes older authorized deals, isolates tenants and totals only open deals by currency', async () => {
    const target = new URL(url!);
    if (!['postgresql:', 'postgres:'].includes(target.protocol)
      || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
      || !/^\/qa_[a-z0-9_]+$/.test(target.pathname)
      || [...target.searchParams.keys()].some(key => !['schema', 'connection_limit'].includes(key))) {
      throw new Error('QA_CRM_DATABASE_URL must point at a local qa_ database');
    }
    const db = new PrismaClient({ datasources: { db: { url: url! } } });
    const tenantId = 'qa-' + randomUUID();
    const otherTenant = 'qa-' + randomUUID();
    const ownerId = 'rep-' + randomUUID();
    const tenants = { tenantId: { in: [tenantId, otherTenant] } };
    const app = Fastify();
    app.addHook('preHandler', async request => {
      Object.assign(request, { user: { tenantId, sub: ownerId, email: 'rep@example.test', roles: ['REP'], permissions: ['deals:read:own'] } });
    });
    async function recordsFor(tenantId: string) {
      const account = await db.account.create({ data: { tenantId, ownerId, name: 'QA Company', tags: [] } });
      const pipeline = await db.pipeline.create({ data: { tenantId, name: 'QA Sales', currency: 'EGP' } });
      const stage = await db.stage.create({ data: { tenantId, name: 'Discovery', pipelineId: pipeline.id, order: 0 } });
      return { tenantId, ownerId, accountId: account.id, pipelineId: pipeline.id, stageId: stage.id, tags: [], competitors: [] };
    }
    try {
      await registerDealsRoutes(app, db as never, { publish: vi.fn() } as never);
      const base = await recordsFor(tenantId);
      const other = await recordsFor(otherTenant);
      await db.deal.createMany({ data: [
        ...Array.from({ length: 100 }, (_, i) => ({
          ...base, name: 'Recent ' + i, currency: 'EGP', amount: 100, updatedAt: new Date('2026-12-16'),
        })),
        { ...base, name: 'Old renewal', currency: 'EGP', amount: 440000, updatedAt: new Date('2024-03-19') },
        { ...base, name: 'US deal', currency: 'USD', amount: 2500 },
        { ...base, name: 'Won deal', currency: 'EGP', amount: 50000, status: 'WON' },
        { ...base, name: 'Other rep', ownerId: 'unrelated', currency: 'USD', amount: 999999 },
        { ...other, name: 'Other tenant', currency: 'USD', amount: 999999 },
      ] });
      const response = await app.inject({ method: 'GET', url: '/api/v1/deals?view=salesSnapshot' });
      expect(response.statusCode, response.payload.slice(0, 200)).toBe(200);
      const { data } = response.json();
      expect(data.total).toBe(103);
      expect(data.openTotals).toEqual({ EGP: 450000, USD: 2500 });
      const names = data.data.map((d: { name: string }) => d.name);
      expect(new Set(names).size).toBe(103);
      expect(names).toContain('Old renewal');
      expect(names).not.toContain('Other tenant');
      expect(names).not.toContain('Other rep');
    } finally {
      await app.close();
      try {
        await db.$transaction([
          db.deal.deleteMany({ where: tenants }),
          db.stage.deleteMany({ where: tenants }),
          db.pipeline.deleteMany({ where: tenants }),
          db.account.deleteMany({ where: tenants }),
        ]);
      } finally { await db.$disconnect(); }
    }
  }, 30000);
});
