import { randomUUID } from 'node:crypto';
import { TOPICS } from '@nexus/kafka';
import type { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';

export type SettlementTx = Prisma.TransactionClient;
type Event = 'order.updated' | 'quote.updated' | 'invoice.created' | 'milestone.due' |
  'contract.created' | 'contract.signed' | 'contract.updated' | 'contract.renewing' | 'quote.created';

export async function recordSettlement(
  tx: SettlementTx, tenantId: string, actorId: string, type: Event, aggregateId: string,
  payload: Prisma.InputJsonObject
) {
  const aggregateType = type.split('.')[0]!;
  const eventId = randomUUID();
  const event = { type, tenantId, actorId, eventId, occurredAt: new Date().toISOString(), payload };
  await tx.cpqTransitionLedger.create({ data: {
    tenantId, actorId, entity: aggregateType, entityId: aggregateId, action: type,
    idempotencyKey: eventId, status: 'COMPLETED', result: payload, source: 'settlement',
  } });
  const record = {
    tenantId, aggregateType, aggregateId, key: aggregateId,
    payload: event, correlationId: eventId, headers: { eventType: type, source: 'finance-service', tenantId },
  };
  switch (type) {
    case 'contract.created':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'contract.created', topic: TOPICS.CONTRACTS, } });
      break;
    case 'contract.signed':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'contract.signed', topic: TOPICS.CONTRACTS, } });
      break;
    case 'order.updated':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'order.updated', topic: TOPICS.QUOTES, } });
      break;
    case 'quote.updated':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'quote.updated', topic: TOPICS.QUOTES, } });
      break;
    case 'quote.created':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'quote.created', topic: TOPICS.QUOTES, } });
      break;
    case 'invoice.created':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'invoice.created', topic: TOPICS.INVOICES, } });
      break;
    case 'milestone.due':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'milestone.due', topic: TOPICS.INVOICES, } });
      break;
    case 'contract.renewing':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'contract.renewing', topic: TOPICS.CONTRACTS, } });
      break;
    case 'contract.updated':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'contract.updated', topic: TOPICS.CONTRACTS, } });
      break;
  }
}
