import { authorizeWhatsApp } from '../whatsapp/authorization.js';
import { createHash, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/comm-client/index.js';
import { acceptCampaign } from './campaign.consumer.js';
import { createOutboxService } from '../services/outbox.service.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async original => ({ ...await original<object>(), callInternalService: lookup }));

const url = process.env.NEXUS_TEST_COMM_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_comm_service|nexus_comm)$/.test(target.pathname)) {
    throw new Error('Expected a local comm test database');
  }
}

it.skipIf(!url)('rechecks consent, holds on lookup outage and consumes a replay once', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const send = vi.fn().mockResolvedValue(undefined);
  const worker = createOutboxService(db, { send } as never, {} as never);
  const delivery = (campaignId: string) => ({ campaignId, deliveryId: createHash('sha256')
    .update(JSON.stringify([tenantId, campaignId, 'buyer@example.test'])).digest('hex') });
  const contentDigest = createHash('sha256').update(JSON.stringify(['Offer','Details'])).digest('hex');
  const request = { ...delivery('first'), contentDigest, memberId: 'member',
    entityId: 'buyer', entityType: 'CONTACT', email: 'buyer@example.test', subject: 'Offer', contentHtml: 'Details' };
  const id = 'campaign-' + request.deliveryId;
  try {
    await expect(acceptCampaign(db, 'other', request)).rejects.toThrow(/does not match/);
    await Promise.all([1,2].map(() => acceptCampaign(db,tenantId,request)));
    lookup.mockRejectedValueOnce(new Error('CRM unavailable'));
    await worker.processQueue(tenantId);
    expect(send).not.toHaveBeenCalled();
    expect((await worker.retryHeld('other', id)).count).toBe(0);
    expect((await worker.retryHeld(tenantId, id, 'operator')).count).toBe(1);
    lookup.mockResolvedValueOnce({ data: request }).mockResolvedValueOnce({ data: { ...request, doNotEmail: true } });
    await worker.processQueue(tenantId);
    expect(send).not.toHaveBeenCalled();
    expect((await worker.retryHeld(tenantId, id)).count).toBe(0);
    const held = await db.commOutbox.findFirstOrThrow({ where: { tenantId, id } });
    expect(held.decisions.map(v => JSON.parse(v).status)).toEqual(['HELD','QUEUED','SUPPRESSED']);
    expect(JSON.parse(held.decisions[1]!).actor).toBe('operator');
    const allowed = { ...request, memberId: 'second', ...delivery('second') };
    await acceptCampaign(db,tenantId,allowed);
    await expect(acceptCampaign(db, tenantId, { ...allowed, contentHtml: 'tampered' })).rejects.toThrow(/conflicts/);
    lookup.mockResolvedValueOnce({ data: allowed }).mockResolvedValueOnce({ data: { ...allowed, doNotEmail: false } });
    await worker.processQueue(tenantId);
    await acceptCampaign(db,tenantId,allowed);
    await worker.processQueue(tenantId);
    expect(send).toHaveBeenCalledTimes(1);
    const receipts = await db.outboxMessage.findMany({ where: { tenantId, eventType: 'campaign.delivery.recorded' } });
    expect(receipts.map(row => (row.payload as {status:string}).status).sort()).toEqual(['SENT','SUPPRESSED']);
    const failed = { ...request, ...delivery('failure'), memberId: 'failed' };
    await acceptCampaign(db, tenantId, failed);
    lookup.mockResolvedValueOnce({ data: failed }).mockResolvedValueOnce({ data: { ...failed, doNotEmail: false } });
    send.mockRejectedValueOnce(new Error('Local sink refused'));
    expect((await worker.processQueue(tenantId)).failed).toBe(1);
    expect(await db.commOutbox.findFirst({ where: { tenantId, entityId: 'failed' } })).toMatchObject({ status: 'FAILED' });
    await acceptCampaign(db, tenantId, failed);
    expect((await worker.processQueue(tenantId)).sent).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
    const email = { executionId: 'cstep', to: request.email, subject: 'Hi', htmlBody: 'Hi', entityType: 'LEAD', entityId: 'lead' };
    await Promise.all([worker.queueEmail(tenantId, email), worker.queueEmail(tenantId, email)]);
    lookup.mockResolvedValueOnce({ data: true }).mockResolvedValueOnce({ data: { email: request.email, doNotEmail: true } });
    await worker.processQueue(tenantId);
    expect(await db.commOutbox.count({ where: { tenantId, entityType: 'LEAD', status: 'SUPPRESSED' } })).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await db.commOutbox.deleteMany({ where: { tenantId } });
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);

it.skipIf(!url)('denies merged contacts, converted leads and withdrawn SMS and WhatsApp at dispatch with evidence', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const send = vi.fn();
  const worker = createOutboxService(db, { send } as never, { send } as never);
  const phone = '+201000000001';
  const address = 'buyer@example.test';
  const phoneNumberId = '123';
  const business = { tenantId, phoneNumberId, wabaId: '1', token: '', tokenEnv: 'WA', secretEnv: 'WA_SECRET' };
  lookup.mockReset();
  try {
    for (const entityType of ['CONTACT','LEAD']) {
      const identity = { entityType, entityId: 'buyer' };
      await worker.queueEmail(tenantId, { ...identity, to: address, subject: 'test', htmlBody: 'test' });
      await worker.queueSms(tenantId, { ...identity, to: phone, body: 'test' });
      lookup.mockRejectedValue(Object.assign(new Error('Converted or merged'), { status: 404 }));
      await Promise.all([worker.processQueue(tenantId), worker.processQueue(tenantId)]);
    }
    const row = await worker.queueSms(tenantId, { entityType: 'CONTACT', entityId: 'survivor', to: phone, body: 'test' });
    lookup.mockResolvedValue({ data: { phone, doNotCall: false, doNotSms: true, doNotWhatsApp: true } });
    await worker.processQueue(tenantId);
    expect((await worker.retryHeld(tenantId, row.id)).count).toBe(0);
    const rows = await db.commOutbox.findMany({ where: { tenantId } });
    expect(rows).toHaveLength(5);
    for (const message of rows) {
      expect(message.status).toBe('SUPPRESSED');
      expect(JSON.parse(message.decisions[0]!)).toMatchObject({ actor: 'comm-service', reason: expect.any(String), occurredAt: expect.any(String) });
    }
    await db.whatsAppConsent.create({ data: { tenantId, phoneNumberId, recipient: phone,
      actor: 'rep', granted: true, occurredAt: new Date(), evidence: 'test' } });
    await db.whatsAppMessage.create({ data: { tenantId, from: phone, to: phoneNumberId,
      direction: 'INBOUND', status: 'RECEIVED', body: 'hello' } });
    expect(await authorizeWhatsApp(db, business, phone, 'rep', { type: 'text', contactId: 'survivor' })).toBe(false);
    expect(await db.whatsAppMessage.findFirst({ where: { tenantId, status: 'SUPPRESSED' } }))
      .toMatchObject({ sentBy: 'rep', createdAt: expect.any(Date), body: 'Recipient or CRM consent changed' });
    expect(send).not.toHaveBeenCalled();
  } finally {
    await db.commOutbox.deleteMany({ where: { tenantId } });
    await db.whatsAppConsent.deleteMany({ where: { tenantId } });
    await db.whatsAppMessage.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);
