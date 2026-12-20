import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/data-client/index.js';
import { externalKey, reserveIdentity } from './import-identity.js';
import { previewCrm } from './import-preview.js';

afterEach(() => vi.unstubAllGlobals());

it('scopes import keys by tenant and entity and rejects missing IDs', async () => {
  expect(externalKey('a', 'tasks', 'id')).toEqual(externalKey('a', 'activities', 'id'));
  expect(externalKey('a', 'tasks', 'id')).not.toEqual(externalKey('b', 'activities', 'id'));
  expect(() => externalKey('a', 'tasks', '  ')).toThrow();
  vi.stubGlobal('fetch', async () => Response.json({ success: true, data: { totalPages: 0, data: [] } }));
  const result = await previewCrm({ module: 'leads', createdBy: 'clp3j12wx0000abcd01234567', tenantId: 'a' },
    'Bearer test', Buffer.from('First,Last,External\nAnn,Lee,old-1\nBob,P,old-1\nMax,C,'), {
      First: 'firstName', Last: 'lastName', External: 'externalId',
    }, async (_module, keys) => keys);
  expect(result.invalid?.map(issue => issue.row)).toEqual([3, 4]);
  expect(result.duplicates).toMatchObject([{ row: 2 }]);
});

const url = process.env.NEXUS_TEST_DATA_DATABASE_URL;
it.skipIf(!url)('reserves an external key once across concurrent uploads and retains ambiguous claims', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const job = { tenantId: randomUUID(), id: randomUUID(), module: 'leads' };
  try {
    const run = () => reserveIdentity(db, job, 'legacy:470');
    const claims = await Promise.allSettled([run(), run()]);
    expect(claims.filter(c => c.status === 'fulfilled')).toHaveLength(1);
    await expect(run()).rejects.toThrow('previously submitted');
    const winner = claims.find(c => c.status === 'fulfilled');
    if (!winner || winner.status !== 'fulfilled') throw new Error('Missing reservation');
    await winner.value.confirm('crm-id');
    await expect(run()).rejects.toThrow('previously submitted');
    expect(await db.crmImportIdentity.findMany({ where: { tenantId: job.tenantId } }))
      .toMatchObject([{ recordId: 'crm-id', sourceJobId: job.id }]);
  } finally {
    await db.crmImportIdentity.deleteMany({ where: { tenantId: job.tenantId } });
    await db.$disconnect();
  }
});
