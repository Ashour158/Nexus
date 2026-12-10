import { PrismaClient } from '../../../node_modules/.prisma/crm-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { createTenantPrismaExtension } from '@nexus/service-utils/prisma-tenant';
import { withFieldEncryption } from '@nexus/security';
import { alsStore } from './request-context.js';
import { OutboxPublisher } from '@nexus/outbox';
import { TOPICS } from '@nexus/kafka';
import { invalidateListCache, cachedEntityForModel } from './lib/read-cache.js';

// DealRoom is exempt from tenant auto-scoping: the PUBLIC customer link
// (`GET /deal-rooms/:slug/public`, no JWT) looks a room up by its globally-unique
// random slug BEFORE any tenant is known, which otherwise throws TenantContextError
// under fail-closed enforcement. Safe because every AUTHENTICATED deal-room query
// already filters by an explicit `tenantId: jwt.tenantId`, and the slug is
// unguessable — so this is never the sole isolation boundary.
const skipTenantModels = new Set<string>(['DealRoom']);

const softDeleteModels = new Set([
  'Lead', 'Contact', 'Deal', 'Account', 'Activity', 'Note', 'Quote',
  'Pipeline', 'Stage', 'EmailThread', 'Competitor', 'Territory', 'SalesRep',
  'EnrichmentJob', 'LeadScore', 'AccountHealthScore', 'LeadScoringRule',
  'CustomFieldDefinition', 'Attachment', 'WinLossReason', 'FieldPermission',
  'ValidationRule', 'DuplicateGroup', 'DuplicateRule', 'ConsentRecord', 'DealRoom',
  'DealCompetitor', 'LeadRoutingEvent', 'DealRoomDocument', 'MutualActionItem',
  'Quota',
]);

const readOperations = new Set([
  'findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow',
  'count', 'aggregate', 'groupBy',
]);

function applySoftDeleteFilter(model: string, args: unknown): unknown {
  if (!softDeleteModels.has(model)) return args;
  const a = (args || {}) as Record<string, unknown>;
  const where = (a.where || {}) as Record<string, unknown>;
  if (where.deletedAt === undefined) {
    where.deletedAt = null;
  }
  return { ...a, where };
}

/* ─── Event publishing mapping ────────────────────────────────────────────── */

const MODEL_TOPIC_MAP: Record<string, string> = {
  Contact: TOPICS.CONTACTS,
  Deal: TOPICS.DEALS,
  Account: TOPICS.ACCOUNTS,
  Activity: TOPICS.ACTIVITIES,
  Pipeline: TOPICS.DEALS,
  Stage: TOPICS.DEALS,
  Note: TOPICS.CONTACTS,
  CustomFieldDefinition: 'nexus.crm.custom-fields',
};

function getEventType(model: string, operation: string): string | null {
  const base = model.toLowerCase().replace(/definition$/, '');
  switch (operation) {
    case 'create':
      return `${base}.created`;
    case 'update':
      return `${base}.updated`;
    case 'upsert':
      return `${base}.updated`;
    case 'delete':
      return `${base}.deleted`;
    default:
      return null;
  }
}

/**
 * Deals are the one model whose create path publishes its own event.
 *
 * `deals.service.createDeal` publishes `deal.created` on TOPICS.DEALS with a
 * payload consumers were written against (`dealId`, a numeric `amount`, the
 * forecast fields). The generic outbox path publishes the raw Prisma row, which
 * has no `dealId` and serialises `amount` as a Decimal string, so both firing
 * means every consumer sees the same creation twice with different shapes:
 * blueprint-service reads `payload.dealId` and gets undefined, analytics writes
 * a row with an empty deal id, and workflow-service starts two executions.
 *
 * So a Deal create is not outboxed. Everything else keeps the durable path, and
 * Deal updates and deletes are untouched because nothing publishes those
 * directly.
 */
export function shouldOutboxMutation(model: string, operation: string): boolean {
  if (model === 'Deal' && operation === 'create') return false;
  return true;
}

async function publishMutationEvent(
  prisma: any,
  outbox: OutboxPublisher,
  model: string,
  operation: string,
  result: unknown
) {
  const topic = MODEL_TOPIC_MAP[model];
  if (!topic) return;
  const eventType = getEventType(model, operation);
  if (!eventType) return;
  if (!shouldOutboxMutation(model, operation)) return;

  const record = result as Record<string, unknown> | null;
  if (!record) return;

  const tenantId = record.tenantId as string | undefined;
  if (!tenantId) return;

  const isDelete = operation === 'delete';
  const payload = isDelete
    ? { id: record.id, action: 'DELETED' as const, source: 'crm-service' }
    : { ...record, source: 'crm-service' };

  try {
    // Best-effort outbox write. Full transactional safety requires wrapping
    // the mutation + outbox.schedule in an explicit $transaction at the service layer.
    await outbox.publish(
      prisma,
      topic,
      payload,
      { eventType, tenantId, aggregateId: record.id as string | undefined }
    );
  } catch (err) {
    const requestId = alsStore.get('requestId') as string | undefined;
    console.error(`Failed to outbox ${eventType} event:`, err, { requestId, payload });
  }
}

export function createCrmPrisma() {
  const outbox = new OutboxPublisher('crm-service');

  const base = createPrismaClientWithReplicas(
    (url: string) =>
      new PrismaClient({
        datasources: {
          db: { url },
        },
      }),
    { connectionLimit: 3, poolTimeout: 10, writeUrl: process.env.CRM_DATABASE_URL }
  );

  // Wire field-level encryption for PII fields (GDPR Art. 32 compliance)
  const encryptionKey = process.env.ENCRYPTION_MASTER_KEY;
  if (encryptionKey && encryptionKey.length >= 32) {
    withFieldEncryption(base as any, encryptionKey, [
      // firstName/lastName are PII too (audit: "plaintext CRM contact names").
      // Substring search on encrypted columns is impossible in SQL — the list
      // endpoints' `q` filter therefore decrypt-side filters (see
      // filterDecryptedByQuery in contacts/leads services) instead of WHERE
      // contains, which silently matched nothing on encrypted fields anyway.
      { model: 'Contact', fields: ['firstName', 'lastName', 'email', 'phone', 'mobile', 'address'] },
      { model: 'Account', fields: ['email', 'phone', 'billingAddressLine1', 'billingAddressLine2', 'shippingAddressLine1', 'shippingAddressLine2'] },
      { model: 'Note', fields: ['content'] },
      { model: 'Lead', fields: ['firstName', 'lastName', 'email', 'phone', 'address'] },
    ]);
  }

  const tenantExt = createTenantPrismaExtension(base, {
    getTenantId: () => alsStore.get('tenantId') as string | undefined,
    skipModels: skipTenantModels,
  });

  const softDeleteExt = {
    query: {
      $allModels: {
        async $allOperations({
          model,
          operation,
          args,
          query,
        }: {
          model: string;
          operation: string;
          args: unknown;
          query: (a: unknown) => Promise<unknown>;
        }) {
          if (readOperations.has(operation)) {
            args = applySoftDeleteFilter(model, args);
          }
          return query(args);
        },
      },
    },
  };

  return base.$extends(tenantExt).$extends(softDeleteExt).$extends({
    query: {
      $allModels: {
        async $allOperations({
          model,
          operation,
          args,
          query,
        }: {
          model: string;
          operation: string;
          args: unknown;
          query: (a: unknown) => Promise<unknown>;
        }) {
          const result = await query(args);
          if (['create', 'update', 'delete', 'upsert'].includes(operation)) {
            await publishMutationEvent(base, outbox, model, operation, result);
            // RR-H13: event-driven cache invalidation — drop this entity's cached
            // list/aggregate reads for the tenant on any single-row mutation.
            // Fire-and-forget; the short read TTL bounds staleness if this misses.
            const entity = cachedEntityForModel(model);
            if (entity) {
              const tid = (result as Record<string, unknown> | null)?.tenantId as string | undefined;
              if (tid) {
                void invalidateListCache(entity, tid);
                // Account/Contact writes also move the data-quality dashboard rollup.
                if (entity === 'account' || entity === 'contact') {
                  void invalidateListCache('data-quality', tid);
                }
              }
            }
          }
          return result;
        },
      },
    },
  });
}

export type CrmPrisma = ReturnType<typeof createCrmPrisma>;
