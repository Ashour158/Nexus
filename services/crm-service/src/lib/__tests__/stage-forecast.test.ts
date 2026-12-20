import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { createPipelinesService } from '../../services/pipelines.service.js';

const url = process.env.CRM_TEST_ISOLATION_APP_DATABASE_URL;

it.skipIf(!url)('atomically queues versioned deal snapshots on a stage-only edit under the app role', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const client = createTenantScopedClient(db);
  const tenantId = randomUUID();
  const ownerId = randomUUID();
  try {
    await runInTenantScope({ tenantId }, async () => {
      const account = await client.account.create({ data: { tenantId, ownerId, name: 'Account' } });
      const pipeline = await client.pipeline.create({ data: { tenantId, name: 'Sales' } });
      const stage = await client.stage.create({ data: {
        tenantId, pipelineId: pipeline.id, name: 'Qualified', order: 1, probability: 40,
      } });
      const base = { tenantId, ownerId, accountId: account.id, pipelineId: pipeline.id,
        stageId: stage.id, name: 'Test', amount: 1000, currency: 'USD', probability: 40 };
      const open = await client.deal.create({ data: { ...base, expectedCloseDate: new Date('2027-01-01') } });
      const omitted = await client.deal.create({ data: { ...base, amount: 5000, forecastCategory: 'OMITTED' } });
      const archived = await client.deal.create({ data: { ...base, deletedAt: new Date() } });
      await client.deal.create({ data: { ...base, status: 'WON', forecastCategory: 'CLOSED', probability: 100 } });
      const events = () => client.outboxMessage.findMany({ where: { tenantId, eventType: 'deal.updated' } });
      const change = (probability: number) => createPipelinesService(client as never)
        .updateStage(tenantId, pipeline.id, stage.id, { probability });
      await change(10);
      await change(10);
      const messages = await events();
      expect(messages).toHaveLength(2);
      expect(messages.find(m => m.aggregateId === open.id)).toMatchObject({
        topic: 'nexus.crm.deals', status: 'PENDING', tenantId,
        payload: { dealId: open.id, dealVersion: open.version + 1, probability: 10, amount: 1000,
          expectedCloseDate: '2027-01-01T00:00:00.000Z', ownerId, status: 'OPEN', forecastCategory: 'PIPELINE' },
      });
      expect(messages.find(m => m.aggregateId === omitted.id)?.payload).toMatchObject({
        expectedCloseDate: null, forecastCategory: 'OMITTED', probability: 10, amount: 5000,
      });
      await expect(client.$transaction(async tx => {
        await tx.stage.update({ where: { id: stage.id, tenantId }, data: { probability: 80 } });
        throw new Error('abort');
      })).rejects.toThrow('abort');
      expect(await events()).toHaveLength(2);
      expect(await client.deal.findFirstOrThrow({ where: { id: open.id } })).toMatchObject({
        probability: 10, version: open.version + 1,
      });
      await change(0);
      expect((await events()).filter(m => (m.payload as { probability: number }).probability === 0)).toHaveLength(2);
      const restored = await client.deal.update({ where: { id: archived.id }, data: { deletedAt: null } });
      expect(restored.probability).toBe(0);
    });
  } finally {
    await runInTenantScope({ tenantId }, async () => {
      await client.deal.deleteMany({ where: { tenantId } });
      await client.outboxMessage.deleteMany({ where: { tenantId } });
      await client.stage.deleteMany({ where: { tenantId } });
      await client.pipeline.deleteMany({ where: { tenantId } });
      await client.account.deleteMany({ where: { tenantId } });
    });
    await db.$disconnect();
  }
}, 30000);
