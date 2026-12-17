import type { NexusKafkaEvent } from '@nexus/shared-types';
import { NexusConsumer, TOPICS, type NexusProducer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';
import { tenantBound } from '../consumers/tenant-bound.js';
import type { IntegrationPrisma } from '../prisma.js';
import { createLedger, destinations } from './sync.js';

export function erpRuntime(prisma: IntegrationPrisma, producer: NexusProducer, warn: (message: string) => void) {
  const ledgers = destinations().map(config => createLedger(prisma, producer, config));
  let consumer: NexusConsumer | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let delay = 1000;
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

  async function connect() {
    const candidate = new NexusConsumer('integration-service.erp');
    try {
      const accept = tenantBound(async (event: NexusKafkaEvent) => {
        const targets = ledgers.filter(l => l.scope.tenantId === event.tenantId);
        const entityId = (event.payload as { legalEntityId?: string }).legalEntityId;
        if (['invoice.cleared', 'credit_note.issued'].includes(event.type) && !entityId && targets.length > 1) {
          warn('ERP document has no legal entity mapping');
          throw new Error('ERP event requires an unambiguous legal entity');
        }
        if (targets.length && entityId && !targets.some(l => l.scope.legalEntityId === entityId)) {
          warn('ERP document references an unconfigured legal entity');
          throw new Error('No ERP destination for legal entity');
        }
        for (const ledger of targets) await ledger.consume(event);
      });
      candidate.on('account.created', accept);
      candidate.on('quote.approved', accept);
      candidate.on('invoice.cleared', accept);
      candidate.on('credit_note.issued', accept);
      // Existing groups resume committed offsets. A newly enabled destination
      // must also see retained documents from the broker outage window.
      await candidate.subscribe([TOPICS.ACCOUNTS, TOPICS.QUOTES, TOPICS.INVOICES], true);
      if (!stopped) await candidate.start();
      if (stopped) await candidate.disconnect();
      else consumer = candidate;
    } catch {
      await candidate.disconnect().catch(() => undefined);
      if (stopped) return;
      warn('ERP subscription unavailable, retrying');
      reconnect = setTimeout(() => void connect(), delay);
      reconnect.unref();
      delay = Math.min(delay * 2, 30000);
    }
  }

  return {
    async health() {
      return { name: 'erp-subscription', ok: !ledgers.length || Boolean(consumer) };
    },
    async start() {
      if (!ledgers.length || timer) return;
      timer = setInterval(poll, 30000);
      timer.unref();
      poll();
      await connect();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (reconnect) clearTimeout(reconnect);
      await consumer?.disconnect();
      consumer = undefined;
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
