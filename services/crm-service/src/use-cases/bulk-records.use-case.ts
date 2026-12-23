import { leadDirectory } from '../lib/lead-routing.js';
import { InvariantDomainError, NotFoundDomainError, PermissionDomainError, ValidationDomainError, type EngineContext } from '@nexus/domain-core';
import type { NexusProducer } from '@nexus/kafka';
import { topicsForEvent, type JwtPayload } from '@nexus/shared-types';
import type { CrmPrisma } from '../prisma.js';
import { UpdateLeadSchema, UpdateAccountSchema, UpdateContactSchema, UpdateDealSchema } from '@nexus/validation';
import { guardRecordWrite, type SkippedRecord } from '../lib/record-write-guard.js';

export type BulkEntityType = 'contact' | 'deal' | 'lead' | 'account';

/**
 * The CRM domain topic each entity type's bulk-reassign event travels on.
 *
 * The event carries one entity type per publish and travels on that entity's
 * own domain topic. Publishing it on a topic named after the event type is what
 * the catalogue used to allow; nothing subscribes to such a topic, so the event
 * was effectively dropped on the floor. Each entry is checked against the
 * catalogue below, and the explicit switch at the publish site keeps the topic
 * statically visible to scripts/check-event-contracts.mjs.
 */
const REASSIGN_TOPICS: Record<BulkEntityType, string> = {
  contact: 'nexus.crm.contacts',
  account: 'nexus.crm.accounts',
  deal: 'nexus.crm.deals',
  lead: 'nexus.crm.leads',
};

const DECLARED_REASSIGN_TOPICS = topicsForEvent('records.bulk.reassigned');
for (const [entity, topic] of Object.entries(REASSIGN_TOPICS)) {
  if (!DECLARED_REASSIGN_TOPICS.includes(topic)) {
    throw new InvariantDomainError(
      'NO_CATALOGUE_TOPIC',
      `The event catalogue does not declare ${topic} for records.bulk.reassigned (${entity})`
    );
  }
}
export type BulkReassignEntityType = BulkEntityType | 'all';

type ModuleService = {
  update: (tenantId: string, id: string, updates: Record<string, unknown>, userId?: string) => Promise<unknown>;
  archive: (tenantId: string, id: string, deletedBy?: string, deletedByName?: string) => Promise<unknown>;
};

export type BulkRecordsUseCaseDeps = {
  services: Record<BulkEntityType, ModuleService>;
  prisma: CrmPrisma;
  producer: Pick<NexusProducer, 'publish'>;
};

export type BulkUpdateInput = {
  authorization?: string;
  entityType: BulkEntityType;
  ids: string[];
  updates: Record<string, unknown>;
};

export type BulkDeleteInput = {
  authorization?: string;
  entityType: BulkEntityType;
  ids: string[];
  hard?: boolean;
};

export type BulkTagInput = {
  authorization?: string;
  entityType: BulkEntityType;
  ids: string[];
  addTags: string[];
  removeTags: string[];
};

export type BulkReassignInput = {
  authorization?: string;
  entityType: BulkReassignEntityType;
  ids?: string[];
  toUserId: string;
  fromUserId?: string;
};

const ALLOWED_FIELDS: Record<BulkEntityType, string[]> = {
  contact: ['tags', 'isActive', 'doNotEmail', 'doNotCall', 'country', 'city', 'department'],
  deal: ['forecastCategory', 'tags'],
  lead: ['rating', 'tags', 'doNotContact'],
  account: ['type', 'tier', 'tags', 'country', 'city'],
};

function actor(ctx: EngineContext) {
  return ctx.audit.actor;
}

/**
 * Reconstruct a JwtPayload from the engine actor so the shared record-write
 * guard (record lock → sharing) can be applied per-record on bulk paths.
 */
function jwtFromCtx(ctx: EngineContext): JwtPayload {
  const a = actor(ctx);
  // Permissions travel with the actor and MUST travel with this payload too. The
  // record-write guard resolves the caller's record scope from them; without them
  // every record looked unscopable, which used to degrade silently to an
  // owner-only check and now refuses the write outright. A bulk edit that drops
  // every row is the same defect seen from the other side.
  return {
    sub: a.userId,
    tenantId: a.tenantId,
    email: a.email ?? '',
    roles: a.roles ?? [],
    permissions: a.permissions ?? [],
  };
}

function requireManagerOrAdmin(ctx: EngineContext): void {
  const roles = new Set(actor(ctx).roles.map((role) => role.toLowerCase()));
  if (!['admin','super_admin','manager','sales_manager'].some(role=>roles.has(role))) {
    throw new PermissionDomainError('BULK_REASSIGN_FORBIDDEN', 'Only admins and managers can bulk reassign');
  }
}

const schemas = { lead: UpdateLeadSchema, account: UpdateAccountSchema, contact: UpdateContactSchema, deal: UpdateDealSchema };

function filterAllowedFields(entityType: BulkEntityType, updates: Record<string, unknown>): Record<string, unknown> {
  const safeUpdates: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(updates)) {
    if (!ALLOWED_FIELDS[entityType].includes(key)) {
      throw new ValidationDomainError('UNSUPPORTED_FIELD', 'Use the dedicated action for this field.');
    }
    safeUpdates[key] = value;
  }
  const parsed = schemas[entityType].safeParse(safeUpdates);
  if (!parsed.success) throw new ValidationDomainError('INVALID_BULK_UPDATE', 'Invalid update values.');
  return parsed.data;
}

async function findRowsForEntity(prisma: CrmPrisma, entityType: BulkEntityType, where: Record<string, unknown>) {
  const client = (prisma as unknown as Record<BulkEntityType, { findMany: (args: unknown) => Promise<Array<{ id: string; tags?: string[] }>> }>)[entityType];
  return client.findMany({ where, select: { id: true, tags: true } });
}

type RowIssue = SkippedRecord | { id: string; status: 500; code: 'UNCONFIRMED'; message: string };

export function createBulkRecordsUseCase(deps: BulkRecordsUseCaseDeps) {
  // A service can fail after committing. Never claim a failed write is safe to replay.
  async function applyRows(ctx: EngineContext, entity: BulkEntityType, ids: string[],
    token: string | undefined, write: (id: string) => Promise<unknown>,
    alreadyAssigned?: (id: string) => boolean) {
    let unchanged = 0;
    const completed: string[] = [];
    const skipped: RowIssue[] = [];
    const jwt = jwtFromCtx(ctx);
    for (const id of new Set(ids)) {
      try {
        const guard = await guardRecordWrite(deps.prisma, jwt, entity, id, token);
        if (!guard.ok) {
          skipped.push({ id, status: guard.status, code: guard.code, message: guard.message });
          continue;
        }
        // Even a no-op must pass record locks, sharing and ownership checks.
        if (alreadyAssigned?.(id)) {
          unchanged++;
          continue;
        }
        await write(id);
        completed.push(id);
      } catch {
        skipped.push({ id, status: 500, code: 'UNCONFIRMED', message: 'Check this record before retrying.' });
      }
    }
    return { completed, skipped, unchanged };
  }

  async function bulkUpdate(ctx: EngineContext, input: BulkUpdateInput): Promise<{ updated: number; skipped: RowIssue[] }> {
    const safeUpdates = filterAllowedFields(input.entityType, input.updates);
    if (!Object.keys(safeUpdates).length) {
      throw new ValidationDomainError('NO_VALID_BULK_UPDATE_FIELDS', 'No valid update fields provided');
    }

    const { completed, skipped } = await applyRows(ctx, input.entityType, input.ids, input.authorization,
      id => deps.services[input.entityType].update(actor(ctx).tenantId, id, safeUpdates, actor(ctx).userId));
    const count = completed.length;

    if (count) await deps.producer.publish(REASSIGN_TOPICS[input.entityType], {
      type: `${input.entityType}.bulk.updated`,
      tenantId: actor(ctx).tenantId,
      userId: actor(ctx).userId,
      entityType: input.entityType,
      ids: completed,
      updates: safeUpdates,
      payload: { entityType: input.entityType, ids: completed, updates: safeUpdates, count },
      count,
    });

    return { updated: count, skipped };
  }

  async function bulkDelete(ctx: EngineContext, input: BulkDeleteInput): Promise<{ deleted: number; skipped: RowIssue[] }> {
    if (input.hard) {
      throw new InvariantDomainError(
        'UNSUPPORTED_BULK_HARD_DELETE',
        'Hard delete is not supported through bulk operations. Use module-specific archival governance.'
      );
    }

    const { completed, skipped } = await applyRows(ctx, input.entityType, input.ids, input.authorization,
      id => deps.services[input.entityType].archive(actor(ctx).tenantId, id, actor(ctx).userId, actor(ctx).email));
    const count = completed.length;

    if (count) await deps.producer.publish(REASSIGN_TOPICS[input.entityType], {
      type: `${input.entityType}.bulk.deleted`,
      tenantId: actor(ctx).tenantId,
      userId: actor(ctx).userId,
      entityType: input.entityType,
      ids: completed,
      hard: false,
      payload: { entityType: input.entityType, ids: completed, hard: false, count },
      count,
    });

    return { deleted: count, skipped };
  }

  async function bulkTag(ctx: EngineContext, input: BulkTagInput): Promise<{ processed: number; skipped: RowIssue[] }> {
    const rows = await findRowsForEntity(deps.prisma, input.entityType, {
      id: { in: input.ids },
      tenantId: actor(ctx).tenantId,
      deletedAt: null,
    });

    const byId = new Map(rows.map(row => [row.id, row]));
    const { completed, skipped } = await applyRows(ctx, input.entityType, input.ids, input.authorization, id => {
      const row = byId.get(id);
      if (!row) throw new Error('Record unavailable');
      const existing = row.tags ?? [];
      const tags = [...new Set([...existing.filter(tag => !input.removeTags.includes(tag)), ...input.addTags])];
      return deps.services[input.entityType].update(actor(ctx).tenantId, id, { tags }, actor(ctx).userId);
    });
    return { processed: completed.length, skipped };

  }

  async function bulkReassign(ctx: EngineContext, input: BulkReassignInput): Promise<{ results: Record<string, number>; unchanged: Record<string, number>; skipped: RowIssue[] }> {
    requireManagerOrAdmin(ctx);

    const targetUser = input.authorization ? (await leadDirectory(input.authorization, input.entityType === "lead")).has(input.toUserId) : await deps.prisma.user.findFirst({ where: { id: input.toUserId, tenantId: actor(ctx).tenantId, isActive: true } });
    if (!targetUser) {
      throw new NotFoundDomainError('TARGET_USER_NOT_IN_TENANT', 'Target user does not exist in this tenant');
    }

    const where = input.ids?.length
      ? { id: { in: input.ids }, tenantId: actor(ctx).tenantId, deletedAt: null }
      : input.fromUserId
        ? { ownerId: input.fromUserId, tenantId: actor(ctx).tenantId, deletedAt: null }
        : null;

    if (!where) {
      throw new ValidationDomainError('BULK_REASSIGN_SCOPE_REQUIRED', 'Provide either ids or fromUserId');
    }

    const entities: BulkEntityType[] = input.entityType === 'all' ? ['contact', 'deal', 'lead', 'account'] : [input.entityType];
    const results: Record<string, number> = {};
    const skipped: RowIssue[] = [];
    const unmatched = new Set(input.ids ?? []);
    const unchanged: Record<string, number> = {};
    for (const entity of entities) {
      // A duplicate transfer must not create a new revision or revoke an existing
      // regulatory approval. Fence a real transfer against a concurrent edit.
      const query = { where, select: { id: true, ownerId: true } };
      const rows: { id: string; ownerId: string | null; version?: number }[] =
        entity === 'deal' ? await deps.prisma.deal.findMany({ where, select: { ...query.select, version: true } })
        : entity === 'contact' ? await deps.prisma.contact.findMany(query)
        : entity === 'account' ? await deps.prisma.account.findMany(query)
        : await deps.prisma.lead.findMany(query);
      const byId = new Map(rows.map(row => [row.id, row]));
      for (const row of rows) unmatched.delete(row.id);
      const { completed, skipped: issues, unchanged: count } = await applyRows(
        ctx, entity, [...byId.keys()], input.authorization,
        id => deps.services[entity].update(actor(ctx).tenantId, id, {
          ownerId: input.toUserId,
          ...(entity === 'deal' && { version: byId.get(id)?.version }),
        }, actor(ctx).userId),
        id => byId.get(id)?.ownerId === input.toUserId,
      );
      unchanged[entity + 's'] = count;
      results[entity + 's'] = completed.length;
      skipped.push(...issues);
      if (!completed.length) continue;

      const payload = {
        tenantId: actor(ctx).tenantId,
        userId: actor(ctx).userId,
        toUserId: input.toUserId,
        fromUserId: input.fromUserId,
        results: { [`${entity}s`]: completed.length },
      };
      switch (entity) {
        case 'contact':
          await deps.producer.publish('nexus.crm.contacts', { type: 'records.bulk.reassigned', entityType: entity, ...payload });
          break;
        case 'account':
          await deps.producer.publish('nexus.crm.accounts', { type: 'records.bulk.reassigned', entityType: entity, ...payload });
          break;
        case 'deal':
          await deps.producer.publish('nexus.crm.deals', { type: 'records.bulk.reassigned', entityType: entity, ...payload });
          break;
        case 'lead':
          await deps.producer.publish('nexus.crm.leads', { type: 'records.bulk.reassigned', entityType: entity, ...payload });
          break;
      }
    }

    // Report missing, archived and inaccessible IDs identically. With
    // entityType=all count an ID only once across the four searches.
    for (const id of unmatched) {
      skipped.push({ id, status: 403, code: 'FORBIDDEN', message: 'Record unavailable for reassignment.' });
    }
    return { results, skipped, unchanged };
  }

  return { bulkUpdate, bulkDelete, bulkTag, bulkReassign };
}
