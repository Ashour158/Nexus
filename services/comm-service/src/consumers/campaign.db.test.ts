import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/comm-client/index.js';
import { acceptCampaign } from './campaign.consumer.js';
import { createOutboxService } from '../services/outbox.service.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async original => ({ ...await original<object>(), callInternalService: lookup }));

const url = process.env.NEXUS_TEST_COMM_DATABASE_URL;
it.skipIf(!url)('rechecks consent, holds on lookup outage and consumes a replay once', async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const send = vi.fn().mockResolvedValue(undefined);
  const worker = createOutboxService(db, { send } as never, {} as never);
  const request = { deliveryId: randomBytes(32).toString('hex'), memberId: 'member',
    entityId: 'buyer', entityType: 'CONTACT', email: 'buyer@example.test', subject: 'Offer', contentHtml: 'Details' };
  const id = 'campaign-' + request.deliveryId;
  try {
    await Promise.all([1,2].map(() => acceptCampaign(db,tenantId,request)));
    lookup.mockRejectedValueOnce(new Error('CRM unavailable'));
    await worker.processQueue(tenantId);
    expect(send).not.toHaveBeenCalled();
    expect((await worker.retryHeld('other', id)).count).toBe(0);
    expect((await worker.retryHeld(tenantId, id)).count).toBe(1);
    lookup.mockResolvedValueOnce({ data: request }).mockResolvedValueOnce({ data: { ...request, doNotEmail: true } });
    await worker.processQueue(tenantId);
    expect(send).not.toHaveBeenCalled();
    expect((await worker.retryHeld(tenantId, id)).count).toBe(0);
    const allowed = { ...request, memberId: 'second', deliveryId: randomBytes(32).toString('hex') };
    await acceptCampaign(db,tenantId,allowed);
    lookup.mockResolvedValueOnce({ data: allowed }).mockResolvedValueOnce({ data: { ...allowed, doNotEmail: false } });
    await worker.processQueue(tenantId);
    await acceptCampaign(db,tenantId,allowed);
    await worker.processQueue(tenantId);
    expect(send).toHaveBeenCalledTimes(1);
    const receipts = await db.outboxMessage.findMany({ where: { tenantId, eventType: 'campaign.delivery.recorded' } });
    expect(receipts.map(row => (row.payload as {status:string}).status).sort()).toEqual(['SENT','SUPPRESSED']);
  } finally {
    await db.commOutbox.deleteMany({ where: { tenantId } });
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);
