import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/data-client/index.js';
import { createImportService } from './import.service.js';
import { previewCrm } from './import-preview.js';
import { importReceipt, type Review } from './import-changes.js';

const url = process.env.NEXUS_TEST_DATA_DATABASE_URL;
it.skipIf(!url)('replays external IDs, changes ten fields, preserves links and reverses only unchanged revisions', async () => {
  if (new URL(url!).hostname !== '127.0.0.1' || new URL(url!).pathname !== '/nexus_suite_data_service') throw Error('Use the isolated data suite');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID(), createdBy = 'clp3j12wx0000abcd01234567', accountId = 'clp3j12wx0000abcd01234568';
  const module = 'contacts';
  const records = new Map<string, Record<string,string>>();
  const service = createImportService(db);
  const mapping = { Key: 'externalId', First: 'firstName', Name: 'lastName', Company: 'accountId', Email: 'email' };
  const source = (change: boolean) => Buffer.from(['Key,First,Name,Company,Email',
    ...Array.from({ length: 12 }, (_, i) => ['old-' + i, 'Sam', (change && i<10 ? 'Updated' : 'Name') + i,accountId,'rep'+i+'@example.org'].join(',')),
    'invalid,Sam,Smith,' + accountId + ',bad-email'].join('\n'));
  const token = 'Bearer local-qa';
  const preview = (changed: boolean) => previewCrm({ tenantId, createdBy, module }, token, source(changed), mapping, undefined, db);
  const run = async (change: boolean, reviews?: Review[]) => {
    const job = await service.createJob(tenantId,module,'test.csv',createdBy,mapping);
    return (await service.processJob(job.id,source(change),undefined,token,reviews))!;
  };
  let revision=0;
  const version = () => new Date(1900000000000 + ++revision).toISOString();
  const writes = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe(token);
    const id = new URL(url).pathname.split('/').at(-1)!;
    const ok = (data: unknown) => Response.json({ success:true, data });
    if (init.method === 'POST') {
      const created = { ...JSON.parse(String(init.body)), id: randomUUID(), tenantId, updatedAt:version() };
      records.set(created.id,created);
      return ok(created);
    }
    if (init.method === 'PATCH') {
      const existing = records.get(id)!;
      if (new Headers(init.headers).get('if-match') !== '"' + existing.updatedAt + '"') return new Response('', {status:412});
      const fields = JSON.parse(String(init.body));
      writes(fields);
      Object.assign(existing,fields,{ updatedAt:version() });
      return ok(existing);
    }
    return ok(id === 'contacts' ? { data:[...records.values()],totalPages:1 } : records.get(id));
  });
  try {
    expect((await preview(false)).invalid).toMatchObject([{row:14,error:expect.stringContaining('email')}]);
    expect(records.size).toBe(0);
    expect(await run(false)).toMatchObject({imported:12,failed:1});
    const same = await preview(false);
    expect(same.changes!.every(row => row.review?.fields.length===0)).toBe(true);
    await run(false,same.changes!.map(row => row.review!));
    expect(writes).not.toHaveBeenCalled();
    const changed = await preview(true);
    const updates = changed.changes!.flatMap(row => row.review?.fields.length ? [row.review] : []);
    expect(updates).toHaveLength(10);
    const receipt = await run(true,changed.changes!.map(row => row.review!));
    expect(receipt.imported).toBe(12);
    expect(records.size).toBe(12);
    expect(writes).toHaveBeenCalledTimes(10);
    expect(writes.mock.calls.every(([fields]) => Object.keys(fields).join() === 'lastName')).toBe(true);
    expect(await importReceipt(db,tenantId,'other',receipt.id,token)).toEqual([]);
    const changedAfter = [...records.values()].find(row => row.lastName === 'Updated1')!;
    Object.assign(changedAfter,{ lastName:'Manual', updatedAt:version() });
    const reversed = await importReceipt(db,tenantId,createdBy,receipt.id,token);
    expect(reversed.filter(row => row.state === 'REVERSED')).toHaveLength(9);
    expect(reversed.filter(row => row.state === 'REVIEW')).toHaveLength(1);
    expect([...records.values()].every(row => row.accountId===accountId && !row.lastName.startsWith('Updated'))).toBe(true);
    expect(changedAfter.lastName).toBe('Manual');
  } finally {
    vi.unstubAllGlobals();
    const where = { tenantId };
    await db.crmImportChange.deleteMany({where});
    await db.crmImportIdentity.deleteMany({where});
    await db.fieldAuditLog.deleteMany({where});
    await db.importJob.deleteMany({where});
    await db.$disconnect();
  }
},30000);
