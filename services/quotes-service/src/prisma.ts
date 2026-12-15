import { getTenantId as getSharedTenantId } from '@nexus/service-utils/request-context';
import { PrismaClient } from '../../../node_modules/.prisma/quotes-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { createTenantPrismaExtension } from '@nexus/service-utils/prisma-tenant';
import { withAmbientTransaction } from '@nexus/service-utils/ambient-transaction';
import { withFieldEncryption } from '@nexus/security';
import { OutboxPublisher, isOutboxWriteRefusal, withOutboxContext } from '@nexus/outbox';
import { TOPICS } from '@nexus/kafka';
import { AsyncLocalStorage } from 'node:async_hooks';

export const tenantAls = new AsyncLocalStorage<{ tenantId: string }>();

const outbox = new OutboxPublisher('quotes-service');

function getEventType(model: string, operation: string): string | null {
  const base = model.toLowerCase();
  switch (operation) {
    case 'create': return `${base}.created`;
    case 'update': return `${base}.updated`;
    case 'upsert': return `${base}.updated`;
    case 'delete': return `${base}.deleted`;
    default: return null;
  }
}

export async function publishEvent(
  prisma: any,
  model: string,
  operation: string,
  result: unknown
) {
  const eventType = getEventType(model, operation);
  if (!eventType) return;
  const record = result as Record<string, unknown> | null;
  if (!record) return;
  const tenantId = record.tenantId as string | undefined;
  if (!tenantId) return;
  const payload = operation === 'delete'
    ? { id: record.id, action: 'DELETED' as const, source: 'quotes-service' }
    : { ...record, source: 'quotes-service' };
  try {
    await outbox.publish(prisma, TOPICS.QUOTES, payload, {
      eventType,
      tenantId,
      aggregateId: record.id as string | undefined,
    } as any);
  } catch (err) {
    // A refusal is the database rejecting the row we wrote, and it will
    // reject every write of that shape until it is fixed. Swallowing it here
    // is how the events stopped without anyone noticing.
    if (isOutboxWriteRefusal(err)) {
      throw withOutboxContext(err, { service: 'quotes-service', model, eventType });
    }
    const store = tenantAls.getStore();
    console.error(`Failed to outbox ${eventType}:`, err, { tenantId: store?.tenantId, payload });
  }
}

export function createQuotesPrisma() {
  const base = createPrismaClientWithReplicas(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    { connectionLimit: 3, poolTimeout: 10, writeUrl: process.env.QUOTES_DATABASE_URL }
  );

  const encryptionKey = process.env.ENCRYPTION_MASTER_KEY;
  if (encryptionKey && encryptionKey.length >= 32) {
    withFieldEncryption(base, encryptionKey, [
      { model: 'Quote', fields: ['terms', 'notes'] },
    ]);
  }

  const tenantExt = createTenantPrismaExtension(base, {
    getTenantId: () => tenantAls.getStore()?.tenantId ?? getSharedTenantId(),
  });

  const extended = base.$extends(tenantExt).$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }: any) {
          const result = await query(args);
          if (['create', 'update', 'delete', 'upsert'].includes(operation)) {
            await publishEvent(base, model, operation, result);
          }
          return result;
        },
      },
    },
  });

  return withAmbientTransaction(extended);
}

export type QuotesPrisma = ReturnType<typeof createQuotesPrisma>;
