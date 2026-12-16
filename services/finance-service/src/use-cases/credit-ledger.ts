import { TOPICS } from '@nexus/kafka';
import type { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';

type Tx = Prisma.TransactionClient;
export async function lockCredit(tx: Tx, tenantId: string, accountId: string) {
  // Covers the first write before a profile exists as well as concurrent overrides.
  const key = JSON.stringify(['credit', tenantId, accountId]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function auditCredit(
  tx: Tx, tenantId: string, actorId: string, aggregateId: string,
  eventType: 'credit_hold.opened' | 'credit_hold.resolved' | 'account.credit_profile_updated',
  fields: Record<string, Prisma.InputJsonValue | null>,
) {
  const aggregateType = eventType === 'account.credit_profile_updated' ? 'account' : 'credit_hold';
  const record = {
    tenantId, key: aggregateId, aggregateType, aggregateId,
    payload: { type: eventType, tenantId, actorId, aggregateId, occurredAt: new Date().toISOString(), ...fields },
    headers: { eventType, source: 'finance-service', tenantId, aggregateType },
  };
  switch (eventType) {
    case 'account.credit_profile_updated':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'account.credit_profile_updated', topic: TOPICS.INVOICES, } });
      break;
    case 'credit_hold.opened':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'credit_hold.opened', topic: TOPICS.INVOICES, } });
      break;
    case 'credit_hold.resolved':
      await tx.outboxMessage.create({ data: { ...record, eventType: 'credit_hold.resolved', topic: TOPICS.INVOICES, } });
      break;
  }
}
