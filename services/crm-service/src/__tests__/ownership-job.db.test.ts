import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { transferRecords } from '../routes/internal-governance.routes.js';

const url = process.env.NEXUS_TEST_CRM_DATABASE_URL;
it.skipIf(!url)('replays the transfer receipt without claiming newly assigned records or changing authorship', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = createTenantScopedClient(raw);
  const tenantId = randomUUID();
  const jobId = randomUUID();
  try {
    await runInTenantScope({ tenantId }, async () => {
      const fromUserId = randomUUID();
      const toUserId = randomUUID();
      const job = { tenantId, requestedBy: randomUUID(), jobId, input: {
        kind: 'TRANSFER' as const, fromUserId, toUserId, modules: ['accounts', 'leads'] as ('accounts' | 'leads')[],
      } };
      try {
        const account = await db.account.create({ data: { tenantId, ownerId: fromUserId, name: 'Transfer' } });
        const lead = await db.lead.create({ data: { tenantId, ownerId: fromUserId, firstName: 'Test', lastName: 'Lead' } });
        const note = await db.note.create({ data: { tenantId, accountId: account.id, authorId: fromUserId, content: 'Original' } });
        const counts = await transferRecords(db as never, job);
        expect(counts).toEqual({ accounts: 1, leads: 1 });
        const added = await db.account.create({ data: { tenantId, ownerId: fromUserId, name: 'After completion' } });
        expect(await transferRecords(db as never, job)).toEqual(counts);
        expect((await db.lead.findFirstOrThrow({ where: { tenantId, id: lead.id } })).ownerId).toBe(toUserId);
        expect((await db.account.findFirstOrThrow({ where: { tenantId, id: account.id } })).ownerId).toBe(toUserId);
        expect((await db.account.findFirstOrThrow({ where: { tenantId, id: added.id } })).ownerId).toBe(fromUserId);
        expect((await db.note.findFirstOrThrow({ where: { tenantId, id: note.id } })).authorId).toBe(fromUserId);
      } finally {
        await db.fieldChangeLog.deleteMany({ where: { tenantId } });
        await db.note.deleteMany({ where: { tenantId } });
        await db.lead.deleteMany({ where: { tenantId } });
        await db.account.deleteMany({ where: { tenantId } });
      }
    });
  } finally { await raw.$disconnect(); }
});
