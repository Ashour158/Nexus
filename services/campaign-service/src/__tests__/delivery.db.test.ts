import { it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../../../node_modules/.prisma/campaign-client/index.js';
import { createEngagementService } from '../services/engagement.service.js';
import { createMetricsService } from '../services/metrics.service.js';
import { createCampaignsService } from '../services/campaigns.service.js';

const url = process.env.NEXUS_TEST_CAMPAIGN_DATABASE_URL;
it.skipIf(!url)('queues one intent through a broker outage and credits only the latest confirmed touch once', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const producer = { publish: vi.fn().mockRejectedValue(new Error('offline')) };
  const service = createCampaignsService(db, producer as never);
  const engagement = createEngagementService(db);
  const metrics = createMetricsService(db);
  try {
    const make = (name: string) => db.campaign.create({ data: { tenantId, name, ownerId: 'rep', tags: [],
      subject: 'test', contentHtml: 'test', members: { create: [
        { tenantId, entityType: 'CONTACT', entityId: 'buyer', email: 'buyer@example.test' },
        { tenantId, entityType: 'CONTACT', entityId: 'opt-out', email: 'no@example.test', unsubscribedAt: new Date() },
      ] } }, include: { members: true } });
    const first = await make('first');
    const second = await make('second');
    const buyer = (campaign: typeof first) => campaign.members.find(m => m.entityId === 'buyer')!.id;
    const win = () => engagement.handleDealEvent('deal.won', { tenantId, payload: { primaryContactId: 'buyer', dealId: 'win', amountExact: '100.05', currency: 'EGP' } });
    await win();
    expect(await db.campaignEvent.count({ where: { tenantId } })).toBe(0);
    const results = await Promise.all([service.send(tenantId, first.id), service.send(tenantId, first.id)]);
    expect(results.map(r=>r.requested).sort()).toEqual([0,1]);
    expect(producer.publish).not.toHaveBeenCalled();
    expect((await metrics.metrics(tenantId, first.id))?.delivery).toMatchObject({ requested: 1, accepted: 0 });
    await service.send(tenantId, second.id);
    for (const campaign of [first,second]) {
      const memberId = buyer(campaign);
      const event = { tenantId, payload: { memberId, status: 'SENT', occurredAt: new Date().toISOString() } };
      await engagement.handleReceipt(event);
      await engagement.handleReceipt(event);
      await engagement.handleEmailEvent('email.clicked', event);
    }
    await win();
    await win();
    expect(await db.campaignEvent.count({ where: { tenantId, type: 'converted' } })).toBe(1);
    expect((await metrics.metrics(tenantId, second.id))?.rates).toMatchObject({ openRate: 0, clickRate: 1, conversionRate: 1 });
    expect((await metrics.metrics(tenantId, first.id))?.attribution).toMatchObject({ sourced: 0, influenced: 1 });
    expect((await metrics.metrics(tenantId, second.id))?.attribution).toMatchObject({ sourced: 1, revenue: { EGP: '100.05' } });
    expect((await metrics.metrics(tenantId, first.id))?.rates.conversionRate).toBe(0);
  } finally {
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.campaign.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);
