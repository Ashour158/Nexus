import { NexusConsumer, TOPICS } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import type { TicketPrisma } from '../prisma.js';

// Reassignment is idempotent. Preserve all commercial terms and the original document snapshots.
export async function startMergeConsumer(prisma: TicketPrisma) {
  const consumer = new NexusConsumer('ticket-service.account-merges');
  consumer.on('account.merged', async event => {
    const { tenantId } = event;
    const { accountId, mergedFromId } = (event.payload ?? {}) as Record<string,unknown>;
    if (!tenantId || typeof accountId !== 'string' || !accountId || typeof mergedFromId !== 'string' || !mergedFromId || accountId===mergedFromId) {
      throw new Error('Invalid account merge');
    }
    const update = { where: { tenantId, accountId:mergedFromId }, data:{ accountId } };
    await runInTenantScope({tenantId}, () => prisma.$transaction(async tx => {
      await tx.ticket.updateMany(update);
      await tx.entitlement.updateMany(update);
    }));
  });
  await consumer.subscribe([TOPICS.ACCOUNTS]);
  await consumer.start();
  return consumer;
}
