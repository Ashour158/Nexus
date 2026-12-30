import { NexusConsumer, TOPICS, type NexusProducer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import { CpqPricingEngine } from '../cpq/pricing-engine.js';
import { checkDiscountApproval } from '../lib/discount-approval.js';
import type { FinancePrisma } from '../prisma.js';
import { createDiscountRequestsService } from '../services/discount-requests.service.js';
import { createQuotesService } from '../services/quotes.service.js';
import { canInvoiceOrder, createInvoicesService } from '../services/invoices.service.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';

type Signal = {
  type: string; tenantId: string; eventId: string; source?: string;
  payload: {
    quoteId?: string; acceptedVersion?: number; orderId?: string; accountId?: string;
    status?: string; draftInvoice?: boolean; milestones?: { createOrder?: boolean };
  };
};

export async function advanceMilestone(
  prisma: FinancePrisma, event: Signal,
  convert: (quoteId: string, version: number) => Promise<unknown>,
  draft: (orderId: string) => Promise<unknown>,
) {
  const { tenantId, payload: data, type } = event;
  if (!tenantId || !event.eventId || event.source !== 'finance-service') return;
  if (type === 'quote.accepted' && data.milestones?.createOrder === true) {
    if (!data.quoteId || !data.accountId || !data.acceptedVersion) throw new Error('Missing accepted quote identity');
    const quote = await prisma.quote.findFirst({
      where: { id: data.quoteId, tenantId, accountId: data.accountId }, select: { status: true, version: true },
    });
    if (quote?.status === 'CONVERTED') return;
    if (quote?.status !== 'ACCEPTED' || quote.version !== data.acceptedVersion) throw new Error('Review changed quote before ordering');
    await convert(data.quoteId, data.acceptedVersion);
    return;
  }
  if (data.draftInvoice !== true || (type !== 'quote.converted_to_order' && data.status !== 'CONFIRMED')) return;
  if (!data.orderId || !data.accountId) throw new Error('Missing confirmed order identity');
  const order = await prisma.salesOrder.findFirst({
    where: { id: data.orderId, tenantId, accountId: data.accountId }, select: { status: true, quoteId: true },
  });
  if (!order) throw new Error('Confirmed order missing');
  if (!canInvoiceOrder(order.status)) return;
  const orderId = data.orderId;
  // A replay must neither recreate a void invoice nor bypass scheduled billing.
  const invoice = await prisma.invoice.findFirst({ where: { tenantId, orderId }, select: { id: true } });
  if (invoice) return;
  const schedule = await prisma.paymentSchedule.findFirst({
    where: { tenantId, OR: [{ orderId }, ...(order.quoteId ? [{ quoteId: order.quoteId }] : [])] },
    select: { id: true },
  });
  if (!schedule && order.quoteId && await prisma.serviceEstimate.findFirst({ where: { tenantId, quoteId: order.quoteId } })) return;
  if (!schedule) await draft(orderId);
}

export async function startMilestones(prisma: FinancePrisma, producer: NexusProducer) {
  const commercial = createCommercialRecordsUseCase({
    prisma, producer, quotes: createQuotesService(prisma, producer),
    discountRequests: createDiscountRequestsService(prisma, producer),
    pricingEngine: new CpqPricingEngine(prisma), checkDiscountApproval,
  });
  const invoices = createInvoicesService(prisma, producer);
  const consumer = new NexusConsumer('finance-service.commercial-milestones');
  for (const name of ['quote.accepted', 'quote.converted_to_order', 'order.created', 'order.updated'] as const) {
    consumer.on(name, async raw => {
      const event = raw as unknown as Signal;
      const { tenantId, eventId } = event;
      if (!tenantId || !eventId || event.type !== name) throw new Error('Malformed milestone event');
      await runInTenantScope({ tenantId }, () => advanceMilestone(prisma, event,
        (id, version) => commercial.convertQuoteToOrder({
          audit: {
            actor: { userId: 'commercial-automation', tenantId, roles: ['system'], permissions: ['*'] },
            requestId: eventId, correlationId: eventId, source: 'system',
          }, now: new Date(),
        }, id, { idempotencyKey: 'accepted:' + id + ':' + version, expectedQuoteVersion: version, sourceEventId: eventId }),
        orderId => invoices.createInvoiceFromOrder(tenantId, orderId, {}, 'commercial-automation'),
      ));
    });
  }
  await consumer.subscribe([TOPICS.QUOTES]);
  await consumer.start();
  return consumer;
}
