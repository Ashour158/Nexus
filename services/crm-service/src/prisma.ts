import { reviewedEdit } from './lib/review-events.js';
import { activityVisibility } from './lib/private-coaching.js';
import { activityEventScope } from './lib/activity-events.js';
import { PrismaClient } from '../../../node_modules/.prisma/crm-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { currentTenantScope, createTenantScopedClient } from '@nexus/service-utils';
import { withFieldEncryption } from '@nexus/security';
import { alsStore } from './request-context.js';
import { OutboxPublisher, isOutboxWriteRefusal, withOutboxContext } from '@nexus/outbox';
import { TOPICS } from '@nexus/kafka';
import { invalidateListCache, cachedEntityForModel } from './lib/read-cache.js';

// DealRoom used to be the one model exempt from tenant scoping, because the PUBLIC
// customer link (`GET /deal-rooms/:slug/public`, no JWT) looks a room up by its
// globally-unique random slug before any tenant is known. With the tenant-scoped client
// that exemption is impossible - there is nothing to inject into and no skip list - so
// the public lookup runs through a read-only pin instead
// (lib/deal-room-pin.ts and prisma/migrations/20261212210000_public_surface_policies):
// one transaction binds the slug, a policy admits exactly that row, and the row names
// the tenant every later query runs in.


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

export const MODEL_TOPIC_MAP: Record<string, string> = {
  Contact: TOPICS.CONTACTS,
  Deal: TOPICS.DEALS,
  Account: TOPICS.ACCOUNTS,
  Activity: TOPICS.ACTIVITIES,
  Pipeline: TOPICS.DEALS,
  Stage: TOPICS.DEALS,
  Note: TOPICS.CONTACTS,
  CustomFieldDefinition: 'nexus.crm.custom-fields',
};

/**
 * Static declaration of mutation-extension outbox events whose sole publisher
 * is this Prisma extension rather than an explicit service-layer `.publish()`
 * call (preventing duplicate events; see deals.service.ts and outbox-deal-topic.test.ts).
 */
export const OUTBOX_MUTATION_PUBLISHES = [
  { topic: TOPICS.DEALS, eventType: 'deal.created' },
] as const;

export function getEventType(model: string, operation: string): string | null {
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

export async function publishMutationEvent(
  prisma: any,
  outbox: OutboxPublisher,
  model: string,
  operation: string,
  result: unknown
) {
  if (model === 'Activity' && operation === 'create' && activityEventScope.getStore()) return;
  const topic = MODEL_TOPIC_MAP[model];
  if (!topic) return;
  const eventType = getEventType(model, operation);
  if (!eventType) return;

  const record = result as Record<string, unknown> | null;
  if (!record || (model === 'Activity' && record.entityType === 'COACHING')) return;

  const tenantId = record.tenantId as string | undefined;
  if (!tenantId) return;
  const review = reviewedEdit.getStore();
  if (operation === 'update' && review?.tenantId === tenantId &&
      review.module === model.toLowerCase() && review.recordId === record.id) return;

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
    // A refusal is the database rejecting the row we wrote, and it will
    // reject every write of that shape until it is fixed. Swallowing it here
    // is how the events stopped without anyone noticing.
    if (isOutboxWriteRefusal(err)) {
      throw withOutboxContext(err, { service: 'crm-service', model, eventType });
    }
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
      { model: 'Contact', fields: ['firstName', 'lastName', 'email', 'phone', 'phoneRaw', 'phoneE164', 'mobile', 'mobileE164', 'address'] },
      { model: 'Account', fields: ['email', 'phone', 'billingAddressLine1', 'billingAddressLine2', 'shippingAddressLine1', 'shippingAddressLine2'] },
      { model: 'Note', fields: ['content'] },
      { model: 'Lead', fields: ['firstName', 'lastName', 'email', 'phone', 'phoneRaw', 'phoneE164', 'address'] },
    ]);
  }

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
          // Background readers and generic mutations cannot access coaching
          // records. A private task follows only its authenticated manager.
          if (model === 'Activity' && (readOperations.has(operation) ||
              ['update', 'updateMany', 'delete', 'deleteMany', 'upsert'].includes(operation))) {
            const input = args as { where?: Record<string, unknown> };
            const where = input.where ?? {};
            const existing = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
            args = { ...input, where: { ...where, AND: [...existing, activityVisibility(currentTenantScope()?.userId)] } };
          }
          return query(args);
        },
      },
    },
  };

  const withExtensions = base.$extends(softDeleteExt).$extends({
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

  // The runtime object is the tenant-scoped proxy; the TYPE stays the extension
  // client so every call site keeps its model types (the proxy forwards
  // everything, including $transaction and $queryRaw).
  return createTenantScopedClient(withExtensions as any, {
    onMissingTenant: 'throw',
  }) as unknown as typeof withExtensions;
}

export type CrmPrisma = ReturnType<typeof createCrmPrisma>;
