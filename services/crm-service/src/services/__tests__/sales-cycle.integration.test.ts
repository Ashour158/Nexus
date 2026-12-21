import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../../node_modules/.prisma/crm-client/index.js';
import { createLeadsService } from '../leads.service.js';
import { createActivitiesService } from '../activities.service.js';
import { createDealsService } from '../deals.service.js';

// Exercise real transactions, uniqueness and persisted outcomes. Keep external
// side effects out of this database-only integration test.
vi.mock('../../lib/blueprint-client.js', () => ({ assertValidStageTransition: vi.fn() }));
vi.mock('../../lib/data-quality.js', () => ({
  updateLeadDataQuality: vi.fn().mockResolvedValue(100),
  updateContactDataQuality: vi.fn().mockResolvedValue(100),
  updateAccountDataQuality: vi.fn().mockResolvedValue(100),
  updateDealDataQuality: vi.fn().mockResolvedValue(100),
}));

const url = process.env.QA_CRM_DATABASE_URL;
describe.skipIf(!url)('sales lifecycle on an isolated QA database', () => {
  it('converts once across concurrent retries, retains EGP and records the actual loss', async () => {
    const target = new URL(url!);
    if (!['postgresql:', 'postgres:'].includes(target.protocol)
      || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
      || !/^\/qa_[a-z0-9_]+$/.test(target.pathname)
      || [...target.searchParams.keys()].some(key => !['schema', 'connection_limit'].includes(key))) {
      throw new Error('QA_CRM_DATABASE_URL must point at a local qa_ database');
    }
    const db = new PrismaClient({ datasources: { db: { url: url! } } });
    const tenantId = 'qa-' + randomUUID();
    const ownerId = 'rep-' + randomUUID();
    const events = { publish: vi.fn().mockResolvedValue(undefined) };
    const leads = createLeadsService(db as never, events as never);
    const deals = createDealsService(db as never, events as never);
    try {
      const pipeline = await db.pipeline.create({
        data: { tenantId, name: 'Sales', currency: 'EGP', stages: { create: [
          { tenantId, name: 'New', order: 0, probability: 20 },
          { tenantId, name: 'Lost', order: 1, isLost: true },
        ] } },
        include: { stages: { orderBy: { order: 'asc' } } },
      });
      const lead = await db.lead.create({ data: {
        tenantId, ownerId, firstName: 'QA', lastName: 'Sales', company: 'QA Trading',
        email: 'qa-sales@example.test', tags: [], gdprConsent: true,
      } });
      const input = { createDeal: true, pipelineId: pipeline.id, stageId: pipeline.stages[0]!.id, dealAmount: 42500 };
      await expect(leads.convertLead(tenantId, lead.id, { ...input, stageId: pipeline.stages[1]!.id }))
        .rejects.toThrow('open stage');
      const [one, two] = await Promise.all([leads.convertLead(tenantId, lead.id, input), leads.convertLead(tenantId, lead.id, input)]);
      expect(one.deal?.id).toBe(two.deal?.id);
      expect(one.deal?.currency).toBe('EGP');
      expect(await db.account.count({ where: { tenantId } })).toBe(1);
      expect(await db.contact.count({ where: { tenantId } })).toBe(1);
      expect(await db.deal.count({ where: { tenantId } })).toBe(1);
      expect(events.publish.mock.calls.filter(([, e]) => e.type === 'lead.converted')).toHaveLength(1);
      const tasks = createActivitiesService(db as never, events as never);
      const source = await db.activity.create({ data: {
        tenantId, ownerId, type: 'TASK', subject: 'Send terms', dealId: one.deal!.id,
      } });
      const followUp = { requestId: randomUUID(), subject: 'Call buyer', dueDate: '2027-01-03T08:00:00Z' };
      await Promise.all([tasks.completeActivity(tenantId, source.id, 'Sent', followUp),
        tasks.completeActivity(tenantId, source.id, 'Sent', followUp)]);
      await expect(tasks.completeActivity(tenantId, source.id, 'Sent', {
        ...followUp, dueDate: '2027-01-03T09:00:00Z',
      })).rejects.toThrow(/existing follow-up/);
      expect(await db.activity.count({ where: { tenantId } })).toBe(2);
      expect(await db.activity.findFirst({ where: { id: source.id, tenantId } }))
        .toMatchObject({ subject: 'Send terms', status: 'COMPLETED' });
      expect(await db.activity.findFirst({ where: { tenantId, status: 'PLANNED' } }))
        .toMatchObject({ subject: 'Call buyer', ownerId, dealId: one.deal!.id });
      await expect(deals.moveDealToStage(tenantId, one.deal!.id, pipeline.stages[1]!.id))
        .rejects.toThrow(/loss reason/i);
      expect(await db.deal.findFirst({ where: { tenantId, id: one.deal!.id } }))
        .toMatchObject({ status: 'OPEN', lostReason: null });
      const lost = await deals.moveDealToStage(tenantId, one.deal!.id, pipeline.stages[1]!.id, {
        reason: 'Budget', detail: 'Funding withdrawn',
      });
      expect(lost).toMatchObject({ status: 'LOST', lostReason: 'Budget', lostDetail: 'Funding withdrawn', probability: 0 });
      expect(events.publish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        type: 'deal.lost', payload: expect.objectContaining({ reason: 'Budget', currency: 'EGP' }),
      }));
    } finally {
      try {
        await db.$transaction([
          db.activity.deleteMany({ where: { tenantId } }),
          db.dealContact.deleteMany({ where: { tenantId } }),
          db.deal.deleteMany({ where: { tenantId } }),
          db.contact.deleteMany({ where: { tenantId } }),
          db.account.deleteMany({ where: { tenantId } }),
          db.lead.deleteMany({ where: { tenantId } }),
          db.stage.deleteMany({ where: { tenantId } }),
          db.pipeline.deleteMany({ where: { tenantId } }),
          db.idempotencyKey.deleteMany({ where: { tenantId } }),
        ]);
      } finally { await db.$disconnect(); }
    }
  }, 20000);
});
