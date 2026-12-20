import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/reporting-client/index.js';
import { takeSnapshotNow } from '../src/lib/snapshot.job.js';

const url = process.env.NEXUS_TEST_REPORTING_APP_DATABASE_URL;
it.skipIf(!url)('serializes snapshot replacement and rejects incomplete or mixed totals before deleting prior data', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = createTenantScopedClient(raw);
  const tenantId = randomUUID();
  const stage = { stage: 'Open', currency: 'EGP', dealCount: 2001, totalValue: '20.01', dealIds: ['a'] };
  const fetchSnapshot = vi.fn(async () => Response.json({ success: true, snapshot: [stage] }));
  vi.stubGlobal('fetch', fetchSnapshot);
  try {
    await runInTenantScope({ tenantId }, async () => {
      await Promise.all([takeSnapshotNow(db, tenantId), takeSnapshotNow(db, tenantId)]);
      fetchSnapshot.mockResolvedValueOnce(Response.json({ success: true, data: [] }));
      await expect(takeSnapshotNow(db, tenantId)).rejects.toThrow();
      fetchSnapshot.mockResolvedValueOnce(Response.json({ success: true, snapshot: [stage, { ...stage, currency: 'USD' }] }));
      await expect(takeSnapshotNow(db, tenantId)).rejects.toThrow('Mixed currencies');
      const rows = await db.pipelineSnapshot.findMany({ where: { tenantId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.totalValue.toString()).toBe('20.01');
      expect(rows[0]?.snapshotDate.toISOString()).toMatch(/T00:00:00.000Z$/);
      fetchSnapshot.mockResolvedValueOnce(Response.json({ success: true, snapshot: [] }));
      await takeSnapshotNow(db, tenantId);
      expect(await db.pipelineSnapshot.count({ where: { tenantId } })).toBe(0);
    });
  } finally {
    vi.unstubAllGlobals();
    await runInTenantScope({ tenantId }, () => db.pipelineSnapshot.deleteMany({ where: { tenantId } }));
    await raw.$disconnect();
  }
});
