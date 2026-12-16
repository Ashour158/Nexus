import type { NexusKafkaEvent } from '@nexus/shared-types';
import { NexusConsumer, TOPICS, type NexusProducer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import { tenantBound } from '../consumers/tenant-bound.js';
import type { IntegrationPrisma } from '../prisma.js';
import { createLedger, destinations } from './sync.js';

export function erpRuntime(prisma: IntegrationPrisma, producer: NexusProducer, warn: (message: string) => void) {
  const ledgers = destinations().map(config => createLedger(prisma, producer, config));
  const consumer = new NexusConsumer('integration-service.erp');
  let timer: ReturnType<typeof setInterval> | undefined;
  const running = new Set<typeof ledgers[number]>();

  function poll() {
    for (const ledger of ledgers) {
      if (running.has(ledger)) continue;
      running.add(ledger);
      void runInTenantScope({ tenantId: ledger.scope.tenantId }, async () => {
        await ledger.schedule(new Date());
        await ledger.drain(new Date());
      }).catch(() => warn('ERP queue unavailable')).finally(() => running.delete(ledger));
    }
  }

  return {
    async start() {
      if (!ledgers.length) return;
      const accept = tenantBound(async (event: NexusKafkaEvent) => {
        const targets = ledgers.filter(l => l.scope.tenantId === event.tenantId);
        const entityId = (event.payload as { legalEntityId?: string }).legalEntityId;
        if (['invoice.cleared', 'credit_note.issued'].includes(event.type) && !entityId && targets.length > 1) {
          throw new Error('ERP event requires an unambiguous legal entity');
        }
        for (const ledger of targets) await ledger.consume(event);
      });
      consumer.on('account.created', accept);
      consumer.on('quote.approved', accept);
      consumer.on('invoice.cleared', accept);
      consumer.on('credit_note.issued', accept);
      timer = setInterval(poll, 30000);
      timer.unref();
      poll();
      await consumer.subscribe([TOPICS.ACCOUNTS, TOPICS.QUOTES, TOPICS.INVOICES]);
      await consumer.start();
    },
    async stop() {
      if (timer) clearInterval(timer);
      if (ledgers.length) await consumer.disconnect();
    },
    // A webhook may request reconciliation only. No customer, amount or
    // payment status is trusted until re-read from the configured ERP.
    async notify(tenantId: string, legalEntityId: string) {
      const ledger = ledgers.find(l => l.scope.tenantId === tenantId && l.scope.legalEntityId === legalEntityId);
      if (!ledger) return false;
      await ledger.schedule(new Date(), true);
      return true;
    },
    async history(tenantId: string) {
      return prisma.erpSyncEntry.findMany({
        where: { tenantId }, orderBy: { updatedAt: 'desc' }, take: 100,
        select: { id: true, legalEntityId: true, provider: true, kind: true, sourceKey: true, status: true,
          lastError: true, nextAttemptAt: true, updatedAt: true, attempts: true },
      });
    },
    async retry(tenantId: string, id: string) {
      const result = await prisma.erpSyncEntry.updateMany({
        where: { tenantId, id, status: 'FAILED' },
        data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date() },
      });
      return result.count > 0;
    },
  };
}
