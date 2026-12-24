import { createNotesService } from '../../services/notes.service.js';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { openPipelineStages } from '../../routes/internal-reporting.routes.js';
import { startRottenDealsPoller } from '../rotten-deals.poller.js';

const url = process.env.CRM_TEST_ISOLATION_APP_DATABASE_URL;

it.skipIf(!url)('tracks account completion and alerts once per stage stay under the app role', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const client = createTenantScopedClient(db);
  const tenantId = randomUUID();
  const ownerId = randomUUID();
  const poller = startRottenDealsPoller(client as never, {} as never);
  try {
    await runInTenantScope({ tenantId }, async () => {
      const account = await client.account.create({ data: { tenantId, ownerId, name: 'Account' } });
      const pipeline = await client.pipeline.create({ data: { tenantId, name: 'Pipeline' } });
      const stage = (order: number) => client.stage.create({ data: {
        tenantId, pipelineId: pipeline.id, name: 'Stage ' + order, order, probability: 10, rottenDays: 1,
      } });
      const first = await stage(1);
      const second = await stage(2);
      const entered = new Date('2025-01-01T00:00:00Z');
      const deal = await client.deal.create({ data: {
        tenantId, ownerId, name: 'Opportunity', accountId: account.id,
        pipelineId: pipeline.id, stageId: first.id, stageEnteredAt: entered,
      } });
      const activity = (completedAt: Date) => client.activity.create({ data: {
        tenantId, ownerId, dealId: deal.id, type: 'TASK', subject: 'Call', status: 'COMPLETED', completedAt,
      } });
      const notes = createNotesService(client as never);
      const note = await notes.createNote(tenantId, {
        dealId: deal.id, authorId: ownerId, content: 'Private contents', mentions: [ownerId, 'one', 'one'],
      });
      await notes.updateNote(tenantId, note.id, { mentions: ['one', 'two'] }, ownerId);
      const mentions = await client.outboxMessage.findMany({ where: {
        tenantId, aggregateId: note.id, eventType: 'note.mentioned',
      } });
      expect(mentions.map(m => (m.payload as { userId: string }).userId).sort()).toEqual(['one', 'two']);
      expect(JSON.stringify(mentions)).not.toContain('Private contents');
      const task = await client.activity.create({ data: {
        tenantId, ownerId, dealId: deal.id, type: 'TASK', subject: 'Review', dueDate: new Date('2028-01-01T00:00:00Z'),
      } });
      await client.activity.update({ where: { id: task.id }, data: { status: 'CANCELLED' } });
      const changes = await client.outboxMessage.findMany({ where: {
        tenantId, aggregateId: task.id, eventType: 'notification.requested',
      } });
      expect(changes).toHaveLength(2);
      expect(changes.map(m => m.payload)).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: 'Activity', sourceId: task.id, userId: ownerId, reminderKey: 'TASK_DUE' }),
        expect.objectContaining({ sourceId: task.id, dueAt: null, userId: null }),
      ]));
      const latest = new Date('2026-03-03T12:00:00Z');
      const recent = await activity(latest);
      await activity(entered);
      const lastActivity = async () => (await client.account.findFirstOrThrow({
        where: { id: account.id },
      })).lastActivityAt;
      expect(await lastActivity()).toEqual(latest);
      const reopened = await client.activity.update({ where: { id: recent.id }, data: { status: 'PLANNED' } });
      expect(reopened.completedAt).toBeNull();
      expect(await lastActivity()).toEqual(entered);
      const completed = await client.activity.update({ where: { id: recent.id }, data: { status: 'COMPLETED' } });
      expect(completed.completedAt).toBeInstanceOf(Date);
      expect(await lastActivity()).toEqual(completed.completedAt);
      await client.activity.update({ where: { id: recent.id }, data: { deletedAt: new Date() } });
      expect(await lastActivity()).toEqual(entered);

      const score = await client.deal.update({ where: { id: deal.id }, data: { aiScore: 95 } });
      expect(score.stageEnteredAt).toEqual(entered);
      const counts = await Promise.all([poller.runOnce(tenantId), poller.runOnce(tenantId)]);
      expect(counts.sort()).toEqual([0, 1]);
      expect(await poller.runOnce(tenantId)).toBe(0);
      expect(await client.outboxMessage.count({ where: { aggregateId: deal.id, eventType: 'deal.rotten' } })).toBe(1);
      const moved = await client.deal.update({ where: { id: deal.id }, data: { stageId: second.id } });
      expect(moved.stageEnteredAt.getTime()).toBeGreaterThan(entered.getTime());
      expect(moved.rottenAlertedAt).toBeNull();
      const sample = { tenantId, ownerId, accountId: account.id, pipelineId: pipeline.id,
        stageId: first.id, name: 'Sample', amount: '0.01' };
      await client.deal.createMany({ data: [
        ...Array.from({ length: 2001 }, () => sample),
        { ...sample, deletedAt: new Date() }, { ...sample, status: 'LOST' }, { ...sample, status: 'WON' },
      ] });
      await client.deal.create({ data: { ...sample, currency: 'KWD', amount: '1.125' } });
      const totals = await openPipelineStages(client, tenantId, pipeline.id);
      expect(totals).toContainEqual(expect.objectContaining({ stage: first.name, dealCount: 2001, totalValue: '20.01' }));
      expect(totals).toContainEqual(expect.objectContaining({ stage: first.name, currency: 'KWD', dealCount: 1, totalValue: '1.125' }));
      expect(await openPipelineStages(client, tenantId, 'absent')).toEqual([]);
      expect(await poller.runOnce(tenantId)).toBe(0);
    });
  } finally {
    poller.stop();
    await runInTenantScope({ tenantId }, async () => {
      await client.note.deleteMany({ where: { tenantId } });
      await client.activity.deleteMany({ where: { tenantId } });
      await client.deal.deleteMany({ where: { tenantId } });
      await client.outboxMessage.deleteMany({ where: { tenantId } });
      await client.stage.deleteMany({ where: { tenantId } });
      await client.pipeline.deleteMany({ where: { tenantId } });
      await client.account.deleteMany({ where: { tenantId } });
    });
    await db.$disconnect();
  }
}, 30000);
