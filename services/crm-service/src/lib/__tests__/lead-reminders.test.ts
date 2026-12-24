import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';

const url = process.env.CRM_TEST_ISOLATION_APP_DATABASE_URL;

it.skipIf(!url)('cancels the unassigned timer when an Auth-only owner takes the lead', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const client = createTenantScopedClient(db);
  const tenantId = randomUUID();
  try {
    await runInTenantScope({ tenantId }, async () => {
      const lead = await client.lead.create({ data: {
        tenantId, firstName: 'Test', lastName: 'Buyer', ownerId: randomUUID(), needsAssignment: true,
      } });
      const timers = () => client.outboxMessage.findMany({ where: {
        tenantId, aggregateId: lead.id, eventType: 'notification.requested',
      } });
      expect(await timers()).toMatchObject([{ payload: {
        channel: 'reminder', reminderKey: 'LEAD_UNASSIGNED', userId: lead.ownerId, dueAt: expect.any(String),
      } }]);
      // Only the queue flag changes. No SalesRep link is created.
      await client.lead.update({ where: { id: lead.id, tenantId }, data: { needsAssignment: false } });
      await client.lead.update({ where: { id: lead.id, tenantId }, data: { ownerId: randomUUID() } });
      const rows = await timers();
      expect(rows).toHaveLength(2);
      const latest = rows.map(row => row.payload as { version: string })
        .sort((a, b) => Number(BigInt(b.version) - BigInt(a.version)))[0];
      expect(latest).toMatchObject({ channel: 'reminder', reminderKey: 'LEAD_UNASSIGNED', userId: null, dueAt: null });
    });
  } finally {
    await runInTenantScope({ tenantId }, async () => {
      await client.lead.deleteMany({ where: { tenantId } });
      await client.outboxMessage.deleteMany({ where: { tenantId } });
    });
    await db.$disconnect();
  }
});
