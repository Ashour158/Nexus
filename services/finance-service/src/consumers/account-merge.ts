import { NexusConsumer, TOPICS } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';

// Reassignment is idempotent. Preserve all commercial terms and the original document snapshots.
export async function startMergeConsumer(prisma: FinancePrisma) {
  const consumer = new NexusConsumer('finance-service.account-merges');
  consumer.on('account.merged', async event => {
    const { tenantId } = event;
    const { accountId, mergedFromId } = (event.payload ?? {}) as Record<string,unknown>;
    if (!tenantId || typeof accountId !== 'string' || !accountId || typeof mergedFromId !== 'string' || !mergedFromId || accountId===mergedFromId) {
      throw new Error('Invalid account merge');
    }
    const update = { where: { tenantId, accountId:mergedFromId }, data:{ accountId } };
    await runInTenantScope({tenantId}, () => prisma.$transaction(async tx => {
      await tx.quote.updateMany(update);
      await tx.salesOrder.updateMany(update);
      // Account identity is part of the contract a signer reviews.
      await tx.contract.updateMany({ ...update, data: { accountId, version: { increment: 1 } } });
      await tx.invoice.updateMany(update);
    }));
  });
  await consumer.subscribe([TOPICS.ACCOUNTS]);
  await consumer.start();
  return consumer;
}
