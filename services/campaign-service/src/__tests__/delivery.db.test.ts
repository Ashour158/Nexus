import { createJourneysService } from '../services/journeys.service.js';
import { createSegmentsService } from '../services/segments.service.js';
import { createAttributionService } from '../services/attribution.service.js';
import { createMembersService } from '../services/members.service.js';
import { it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../../../node_modules/.prisma/campaign-client/index.js';
import { createEngagementService } from '../services/engagement.service.js';
import { createMetricsService } from '../services/metrics.service.js';
import { createCampaignsService } from '../services/campaigns.service.js';

const url = process.env.NEXUS_TEST_CAMPAIGN_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_campaign_service|nexus_campaign)$/.test(target.pathname)) {
    throw new Error('Expected a local campaign test database');
  }
}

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
    await db.campaign.update({ where: { id: first.id }, data: { status: 'SCHEDULED', scheduledAt: new Date(0) } });
    const results = [await service.send(tenantId, first.id, new Date()), await service.send(tenantId, first.id)];
    expect(await service.send(tenantId, first.id, new Date())).toMatchObject({ error: 'INVALID_TRANSITION' });
    const concurrent = await make('concurrent');
    const race = await Promise.all([service.send(tenantId, concurrent.id), service.send(tenantId, concurrent.id)]);
    expect(race.map(r => r.requested).sort()).toEqual([0, 1]);
    const members = createMembersService(db, producer as never);
    await expect(members.add(tenantId, first.id, [{ entityType: 'CONTACT', entityId: 'after', email: 'late@example.test' }]))
      .rejects.toThrow(/locked/);
    await expect(members.remove(tenantId, first.id, buyer(first))).rejects.toThrow(/locked/);
    expect(await members.excluded(tenantId, ['NO@example.test', 'buyer@example.test'])).toEqual(['no@example.test']);
    expect(await db.campaignEvent.findFirst({ where: { tenantId, campaignId: first.id, type: 'queued' } }))
      .toMatchObject({ data: { memberIds: [buyer(first)], excluded: 1 } });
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
    expect(await db.campaignAttribution.findMany({ where: { tenantId } })).toMatchObject([{ dealId: 'win', currency: 'EGP' }]);
    expect(await db.campaignEvent.count({ where: { tenantId, type: 'converted' } })).toBe(1);
    const attribution = createAttributionService(db);
    const cost = { amount:'40.00', currency:'EGP', reference:'Partner / 001', incurredOn:'2025-01-01' };
    const writes = await Promise.all([1,2].map(() => attribution.postExpense(tenantId, first.id, 'marketing', cost)));
    expect(writes.map(result => result.repeated).sort()).toEqual([false,true]);
    expect(writes[0].id).toBe(writes[1].id);
    await expect(attribution.postExpense(tenantId, first.id, 'marketing', {...cost, amount:'1'})).rejects.toThrow();
    await expect(attribution.postExpense('other', first.id, 'marketing', cost)).rejects.toThrow();
    const expectedReturn = { cost:'40.00', currency:'EGP', net:'10.03', roiPercent:'25.08' };
    expect(await attribution.summary(tenantId, first.id, 'linear')).toMatchObject({returns:[expectedReturn]});
    expect((await attribution.summaryAll(tenantId,'linear')).rows.find(r => r.campaignId === first.id)?.returns)
      .toMatchObject([expectedReturn]);
    expect(await attribution.summary(tenantId, first.id, 'last')).toMatchObject({returns:[{ roiPercent:'-100.00' }]});
    const reversal = { reverse:writes[0].id, reason:'Supplier credit' };
    await expect(attribution.postExpense(tenantId, second.id, 'marketing', reversal)).rejects.toThrow();
    await attribution.postExpense(tenantId, first.id, 'marketing', reversal);
    expect((await attribution.postExpense(tenantId, first.id, 'marketing', reversal)).repeated).toBe(true);
    expect(await attribution.summary(tenantId, first.id, 'linear')).toMatchObject({
      expenses:[{reference:cost.reference, reversalReason:reversal.reason}], returns:[],
    });
    expect(await db.campaignEvent.count({where:{tenantId,type:'expense.recorded'}})).toBe(1);
    expect(await attribution.summary(tenantId, first.id, 'first')).toMatchObject({ deals: 1, revenue: 100.05 });
    expect(await attribution.summary(tenantId, first.id, 'linear')).toMatchObject({ deals: 1, revenue: 50.03 });
    expect(await attribution.summary(tenantId, second.id, 'linear')).toMatchObject({ deals: 1, revenue: 50.02 });
    expect(await attribution.summary(tenantId, second.id)).toMatchObject({ deals: 1, revenue: 100.05, currency: 'EGP' });
    // Old manual edits could overwrite an automatic allocation without changing its source.
    await db.campaignAttribution.updateMany({ where: { tenantId, dealId: 'win' }, data: { amount: 9999, currency: 'USD' } });
    expect(await attribution.summary(tenantId, second.id)).toMatchObject({ deals: 1, revenue: 100.05, currency: 'EGP' });
    expect((await metrics.metrics(tenantId, second.id))?.rates).toMatchObject({ openRate: 0, clickRate: 1, conversionRate: 1 });
    expect((await metrics.metrics(tenantId, first.id))?.attribution).toMatchObject({ sourced: 0, influenced: 1 });
    expect((await metrics.metrics(tenantId, second.id))?.attribution).toMatchObject({ sourced: 1, revenue: { EGP: '100.05' } });
    expect((await metrics.metrics(tenantId, first.id))?.rates.conversionRate).toBe(0);
    // Immutable receipts reconcile the same source total in all views, even
    // if the original credit was edited or an unpriced win has no allocation.
    const won = (dealId: string, amountExact?: string) => engagement.handleDealEvent('deal.won', {
      tenantId, payload: { dealId, primaryContactId: 'buyer', amountExact, currency: 'KWD' },
    });
    await won('kwd', '10.001');
    await won('kwd', '10.001');
    await won('unpriced');
    const source = { EGP: '100.05', KWD: '10.001' };
    for (const model of ['first', 'last', 'linear'] as const) {
      const report = await attribution.summaryAll(tenantId, model);
      expect(report.portfolio).toEqual({ deals: 2, byCurrency: source, excluded: 1 });
      expect(report.reconciliation).toEqual({ verifiedWins: 3, unpricedWins: 1, source, unallocated: {}, outsidePortfolio: {} });
    }
    await attribution.postExpense(tenantId, first.id, 'marketing', { ...cost, reference: 'Cost 2' });
    expect(await attribution.summary(tenantId, first.id, 'linear')).toMatchObject({
      excluded: 1, returns: [{ cost: '40.00', roiPercent: null, net: null }],
    });
    await db.campaign.update({ where: { id: second.id }, data: { deletedAt: new Date() } });
    expect(await attribution.summaryAll(tenantId, 'linear')).toMatchObject({
      portfolio: { byCurrency: { EGP: '50.03', KWD: '5.001' } },
      reconciliation: { source, outsidePortfolio: { EGP: '50.02', KWD: '5.000' } },
    });
    await db.campaignAttribution.deleteMany({ where: { tenantId, dealId: 'kwd' } });
    expect((await attribution.summaryAll(tenantId, 'first')).reconciliation.unallocated).toEqual({ KWD: '10.001' });
    expect((await attribution.summaryAll('other', 'first')).reconciliation.verifiedWins).toBe(0);
  } finally {
    await db.campaignAttribution.deleteMany({ where: { tenantId } });
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.campaign.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('reconciles a large audience, frozen eligibility and one scheduled intent per unique address', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const producer = { publish: vi.fn().mockResolvedValue(undefined) };
  const members = createMembersService(db, producer as never);
  const service = createCampaignsService(db, producer as never);
  const metrics = createMetricsService(db);
  try {
    const { id } = await db.campaign.create({ data: { tenantId, ownerId: 'rep', name: 'Regional',
      status: 'SCHEDULED', scheduledAt: new Date(0), subject: 'Offer', contentHtml: 'Body', tags: [] } });
    const input = Array.from({ length: 1101 }, (_, i) => ({
      entityType: 'CONTACT' as const, entityId: 'person' + i, email: 'p' + i + '@example.test',
    }));
    const repeated = { ...input[0]!, entityId: 'another', email: 'P0@example.test' };
    expect(await members.add(tenantId, id, [...input, repeated])).toMatchObject({ added: 1101 });
    expect(await members.add(tenantId, id, input)).toMatchObject({ added: 0 });
    const [remove, unsubscribe, live] = (await members.list(tenantId, id, undefined, 1, 3)).items;
    expect(await members.remove(tenantId, id, remove!.id)).toMatchObject({ deleted: true });
    expect(await members.eligibility(tenantId, live!.id)).toBeNull();
    const sends = await Promise.all([service.send(tenantId, id, new Date()), service.send(tenantId, id, new Date())]);
    expect(sends.filter(row => row.requested === 1100)).toHaveLength(1);
    await members.disposition(tenantId, id, unsubscribe!.id, 'UNSUBSCRIBED');
    expect(await members.eligibility(tenantId, unsubscribe!.id)).toBeNull();
    expect(await members.eligibility(tenantId, live!.id)).toMatchObject({ deliveryId: expect.any(String), contentDigest: expect.any(String) });
    expect(await members.eligibility('other', live!.id)).toBeNull();
    expect(await metrics.metrics(tenantId, id)).toMatchObject({ total: 1100, delivery: { requested: 1100 },
      audience: { added: 1101, removed: 1, frozen: true } });
  } finally {
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.campaign.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('invalidates prior recipients across audience edits, evaluation and permission-check races',async()=>{
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const ownerId = 'marketing';
  const records = [{id:'a',email:'east@example.test'}, {id:'b',email:'west@example.test'}];
  const definition=(value:string)=>({module:'contact',match:'ALL',conditions:[{field:'email',operator:'eq',value}]});
  const enroll=vi.fn(async (_tenant:string,_workflow:string,entityId:string)=>({ enrollmentId:entityId }));
  const addMembers=vi.fn(async()=>({added:0,requested:0}));
  let editDuringFetch=false;
  let editDuringConsent=false;
  try {
    const campaign=await db.campaign.create({data:{tenantId,ownerId,name:'Pilot',subject:'Test',contentHtml:'Test',tags:[]}});
    const segments=createSegmentsService(db,{
      records:{list:async()=>{
        if(editDuringFetch){
          editDuringFetch=false;
          await segments.update(tenantId,segment.id,{definition:definition(records[1].email)});
        }
        return records;
      }},fields:{fieldsFor:async()=>[]},addMembers,
    });
    const segment=await segments.create(tenantId,{name:'Regions',ownerId,definition:definition(records[0].email)});
    const journeys=createJourneysService(db,{engine:{enroll,listEnrollments:async()=>({items:[],total:0})},
      eligible:async()=>{
        if(editDuringConsent)await segments.update(tenantId,segment.id,{definition:definition(records[0].email)});
        return true;
      }});
    const journey=await journeys.create(tenantId,{name:'Pilot',campaignId:campaign.id,workflowJourneyId:'flow',segmentId:segment.id});
    await segments.evaluate(tenantId,segment.id);
    editDuringFetch=true;
    await expect(segments.evaluate(tenantId,segment.id)).rejects.toThrow(/changed/);
    expect((await segments.members(tenantId,segment.id,1,25)).items).toHaveLength(0);
    await expect(segments.attachToCampaign(tenantId,campaign.id,segment.id)).rejects.toThrow(/valuate/);
    expect(addMembers).not.toHaveBeenCalled();
    await expect(journeys.launch(tenantId,journey.id)).rejects.toThrow(/current/);
    expect(enroll).not.toHaveBeenCalled();
    await segments.evaluate(tenantId,segment.id);
    editDuringConsent=true;
    await expect(journeys.launch(tenantId,journey.id)).rejects.toThrow(/changed/);
    expect(enroll).not.toHaveBeenCalled();
    editDuringConsent=false;
    await segments.update(tenantId,segment.id,{definition:definition(records[1].email)});
    await segments.evaluate(tenantId,segment.id);
    expect(await journeys.launch(tenantId,journey.id)).toMatchObject({enrolled:1,failed:0});
    expect(enroll.mock.calls.map(call=>call[2])).toEqual(['b']);
  } finally {
    await db.marketingJourneyEnrollment.deleteMany({where:{tenantId}});
    await db.marketingJourney.deleteMany({where:{tenantId}});
    await db.segmentEvaluation.deleteMany({where:{tenantId}});
    await db.segmentMember.deleteMany({where:{tenantId}});
    await db.segment.deleteMany({where:{tenantId}});
    await db.campaign.deleteMany({where:{tenantId}});
    await db.$disconnect();
  }
});
