import { createHash } from 'node:crypto';
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import { z } from 'zod';
import { callInternalService } from '@nexus/service-utils';
import type { CommPrisma } from '../prisma.js';
import { tenantBound } from './tenant-bound.js';

const request = z.object({
  campaignId: z.string().min(1),
  deliveryId: z.string().regex(/^[a-f0-9]{64}$/),
  memberId: z.string().min(1), email: z.string().email(),
  entityType: z.enum(['CONTACT','LEAD']), entityId: z.string().min(1),
  subject: z.string().min(1), contentHtml: z.string().min(1),
});

export async function canDeliver(tenantId: string, memberId: string, email: string, id: string, subject: string, body: string) {
  const { data } = await callInternalService<{ data: { entityType: string; entityId: string; email: string; deliveryId: string; contentDigest: string } | null }>({
    tenantId, service: 'campaign-service', baseUrl: process.env.CAMPAIGN_SERVICE_URL ?? 'http://campaign-service:3025',
    path: '/api/v1/internal/campaigns/eligibility/' + encodeURIComponent(memberId),
  });
  if (!data || data.email.trim().toLowerCase() !== email.toLowerCase() || 'campaign-' + data.deliveryId !== id
    || data.contentDigest !== createHash('sha256').update(JSON.stringify([subject, body])).digest('hex')) return false;
  const recipient = await callInternalService<{ data: { email?: string; doNotEmail?: boolean } }>({
    tenantId, service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
    path: '/api/v1/internal/reporting/recipient/' + data.entityType + '/' + encodeURIComponent(data.entityId),
  }).catch(error => { if (error?.status === 404) return null; throw error; });
  return recipient?.data?.doNotEmail === false && recipient.data.email?.trim().toLowerCase() === email.toLowerCase();
}

export async function acceptCampaign(prisma: CommPrisma, tenantId: string, payload: unknown) {
  // Do not replay pre-migration intents that were never authorized for delivery.
  if (!payload || typeof payload !== 'object' || !('deliveryId' in payload)) return;
  const p = request.parse(payload);
  const expected = createHash('sha256').update(JSON.stringify([tenantId, p.campaignId, p.email.trim().toLowerCase()])).digest('hex');
  if (expected !== p.deliveryId) throw new Error('Delivery does not match campaign and recipient');
  const id = 'campaign-' + p.deliveryId;
  const existing = await prisma.commOutbox.findFirst({ where: { tenantId, id } });
  if (existing) {
    if (existing.entityId !== p.memberId || existing.to !== p.email || existing.subject !== p.subject || existing.body !== p.contentHtml) {
      throw new Error('Delivery replay conflicts with the frozen recipient or content');
    }
    return;
  }
  await prisma.$transaction(async tx => {
    await tx.commOutbox.createMany({ skipDuplicates: true, data: [{
      tenantId, id, channel: 'EMAIL', subject: p.subject, body: p.contentHtml, to: p.email,
      entityType: 'CAMPAIGN_MEMBER', entityId: p.memberId,
      status: 'QUEUED',
    }] });
  });
}

type ReceiptDB = Pick<CommPrisma, 'outboxMessage'>;
export async function campaignReceipt(tx: ReceiptDB, tenantId: string, messageId: string,
  memberId: string, status: 'SENT' | 'SUPPRESSED' | 'FAILED') {
  await tx.outboxMessage.create({ data: {
    tenantId, key: tenantId, topic: TOPICS.EMAILS, eventType: 'campaign.delivery.recorded',
    aggregateId: memberId, headers: { tenantId, source: 'comm-service', eventType: 'campaign.delivery.recorded' },
    payload: { memberId, messageId, status, actor: 'comm-service', reason: status === 'SUPPRESSED' ? 'Eligibility or consent denied' : status, occurredAt: new Date().toISOString() },
  } });
}

export async function startCampaignConsumer(prisma: CommPrisma) {
  const consumer = new NexusConsumer('comm-campaign-delivery-v1');
  consumer.on('campaign.send.requested', tenantBound('campaign.send.requested', async event => {
    await acceptCampaign(prisma, event.tenantId, event.payload);
  }));
  await consumer.subscribe([TOPICS.EMAILS], true);
  await consumer.start();
  return consumer;
}
