import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { runInTenantScope } from '@nexus/service-utils';
import { createStoragePrisma } from '../src/prisma.js';
import { startOrphanCleanupPoller } from '../src/lib/orphan-cleanup.poller.js';

// The tenant-suite job prepares the storage schema and asserts RLS for nexus_app.
// Only the bucket is simulated. Never use the configured storage database here.
const url = process.env.NEXUS_TEST_STORAGE_APP_DATABASE_URL;
it.skipIf(!url)('removes only old orphans and retains live objects from both tenants', async () => {
  const target = new URL(url!);
  if (target.hostname !== '127.0.0.1' || target.pathname !== '/nexus_suite_storage_service' ||
      target.username !== 'nexus_app' || target.search || target.protocol !== 'postgresql:') {
    throw new Error('Use the isolated storage tenant suite database');
  }

  vi.stubEnv('STORAGE_DATABASE_URL', url);
  try {
    const db = createStoragePrisma();
    const tenants = [randomUUID(), randomUUID()];
    const live = tenants.map(tenant => tenant + '/DEAL/test/live.pdf');
    const orphan = tenants[0] + '/DEAL/test/orphan.pdf';
    const fresh = tenants[1] + '/DEAL/test/recent.pdf';
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const removed: string[] = [];
    const bucket = {
      listObjectsV2: () => Readable.from([...live, orphan, fresh, 'unbound.pdf'].map(name => ({
        name, lastModified: name === fresh ? new Date() : old,
      }))),
      removeObject: async (_bucket: string, name: string) => { removed.push(name); },
    };
    try {
      for (const [index, tenantId] of tenants.entries()) {
        await runInTenantScope({ tenantId }, () => db.fileAttachment.create({
          data: { tenantId, storedKey: live[index]!, uploadedBy: 'probe', entityType: 'DEAL',
            entityId: 'test', filename: 'live.pdf', mimeType: 'application/pdf', sizeBytes: 100 },
        }));
      }
      const poller = startOrphanCleanupPoller(db, bucket as never, 'fixture', { enabled: false });
      expect(await poller.runOnce()).toEqual({ scanned: 5, removed: 1 });
      expect(removed).toEqual([orphan]);
      for (const [index, tenantId] of tenants.entries()) {
        const rows = await runInTenantScope({ tenantId }, () => db.fileAttachment.findMany({
          where: { storedKey: { in: live } }, select: { storedKey: true },
        }));
        expect(rows).toEqual([{ storedKey: live[index] }]);
      }
    } finally {
      try {
        for (const [index, tenantId] of tenants.entries()) {
          await runInTenantScope({ tenantId }, () => db.fileAttachment.deleteMany({
            where: { tenantId, storedKey: live[index] },
          }));
        }
      } finally { await db.$disconnect(); }
    }
  } finally { vi.unstubAllEnvs(); }
});
