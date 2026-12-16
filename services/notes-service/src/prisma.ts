import { PrismaClient } from '../../../node_modules/.prisma/notes-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { createTenantScopedClient, currentTenantScope } from '@nexus/service-utils';
import { withFieldEncryption } from '@nexus/security';
import { OutboxPublisher, isOutboxWriteRefusal, withOutboxContext } from '@nexus/outbox';
import { TOPICS } from '@nexus/kafka';

const outbox = new OutboxPublisher('notes-service');

function getEventType(model: string, operation: string): string | null {
  if (model !== 'Note') return null;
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
    ? { id: record.id, action: 'DELETED' as const, source: 'notes-service' }
    : { ...record, source: 'notes-service' };
  try {
    await outbox.publish(prisma, TOPICS.CONTACTS, payload, {
      eventType,
      tenantId,
      aggregateId: record.id as string | undefined,
    } as any);
  } catch (err) {
    // A refusal is the database rejecting the row we wrote, and it will
    // reject every write of that shape until it is fixed. Swallowing it here
    // is how the events stopped without anyone noticing.
    if (isOutboxWriteRefusal(err)) {
      throw withOutboxContext(err, { service: 'notes-service', model, eventType });
    }
    console.error(`Failed to outbox ${eventType}:`, err, {
      tenantId: currentTenantScope()?.tenantId,
      payload,
    });
  }
}

/** The production base client: primary plus replicas, write URL from the env. */
function defaultCreateBase(): any {
  return createPrismaClientWithReplicas(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    { connectionLimit: 3, poolTimeout: 10, writeUrl: process.env.NOTES_DATABASE_URL }
  );
}

/**
 * Prisma client for notes-service, tenant-bound.
 *
 * Until this change the tenant was a WHERE clause injected by
 * `createTenantPrismaExtension`, which the database cannot see: a raw SQL
 * query, a new delegate nobody extended, or a script holding the client read
 * across tenants and returned rows. The client below opens a transaction, binds
 * `app.current_tenant_id` in it, and runs the operation there, so the policy is
 * what decides. With no tenant in scope it refuses instead of running unscoped.
 *
 * The outbox hook is kept, and kept INSIDE the binding: `base.$extends` is
 * applied first and the scoped client wraps the extended client, which is the
 * shape services/crm-service proves against a real database in
 * `__tests__/outbox-transaction.test.ts`. The consequence that matters is that
 * the outbox row a write announces is written on the same transaction as the
 * write (see `getAmbientTransaction` in @nexus/outbox), so a rolled-back note
 * leaves no event behind.
 *
 * `createBase` exists so the binding can be tested without a database; nothing
 * in production passes it.
 */
export function createNotesPrisma(createBase: () => any = defaultCreateBase) {
  const base = createBase();

  const encryptionKey = process.env.ENCRYPTION_MASTER_KEY;
  if (encryptionKey && encryptionKey.length >= 32) {
    withFieldEncryption(base, encryptionKey, [
      { model: 'Note', fields: ['content'] },
    ]);
  }

  const withOutbox = base.$extends({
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

  return createTenantScopedClient(withOutbox, { onMissingTenant: 'throw' });
}

export type NotesPrisma = ReturnType<typeof createNotesPrisma>;

/**
 * A plain client for the health probe.
 *
 * `checkDatabase` runs `SELECT 1` with no tenant, which the scoped client refuses by
 * design; handing the probe the scoped client reports the database down on a healthy
 * service. The probe reads nothing, so it needs no tenant.
 */
let pingClient: any = null;

export function getPingClient() {
  if (!pingClient) {
    pingClient = defaultCreateBase();
  }
  return pingClient;
}
