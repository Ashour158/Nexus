/**
 * Metadata promotion: sandbox → production as a reviewed, recorded operation.
 *
 * The rules this file enforces, in order:
 *   - production metadata is never edited directly; a change is recorded
 *     against a non-production environment;
 *   - a promotion carries a diff computed against the CURRENT production state,
 *     so the reviewer sees which objects, fields, layouts and rules move;
 *   - the approver must be someone other than the requester;
 *   - apply refuses if production drifted since the diff was computed, and
 *     names the objects that drifted;
 *   - a promotion can be reverted (inverse applied) or discarded.
 */
import { createHash } from 'node:crypto';
import { NexusError, NotFoundError, ValidationError } from '@nexus/service-utils';
import { adapterFor, keyString, naturalKey, project, type ObjectAdapter } from './metadata-object-registry.js';
import { ensureEnvironments, PRODUCTION_ENV, type EnvironmentClient, type EnvironmentRow } from './environment.service.js';

type Row = Record<string, unknown>;

interface Delegate {
  findFirst(args: unknown): Promise<Row | null>;
  create(args: unknown): Promise<Row>;
  update(args: unknown): Promise<Row>;
  upsert(args: unknown): Promise<Row>;
  updateMany(args: unknown): Promise<{ count: number }>;
  deleteMany(args: unknown): Promise<{ count: number }>;
  findMany(args: unknown): Promise<Row[]>;
}

/**
 * A promotion the workflow refuses: the wrong state, no second reviewer, or
 * production that moved after review. These are 409s, not server faults, so the
 * client sees a reason it can act on instead of a 500.
 */
export class PromotionRefusedError extends NexusError {
  constructor(message: string, details?: unknown) {
    super('PROMOTION_REFUSED', message, 409, details);
  }
}

export interface PromotionPrisma extends EnvironmentClient {
  metadataChange: Delegate;
  metadataPromotion: Delegate;
  $transaction<T>(fn: (tx: PromotionPrisma) => Promise<T>, options?: { isolationLevel: 'Serializable' }): Promise<T>;
  [delegate: string]: unknown;
}

export interface DiffEntry {
  objectType: string;
  objectKey: string;
  operation: string;
  existsInProduction: boolean;
  changesObject: boolean;
  fields: Array<{ field: string; from: unknown; to: unknown }>;
  noop: boolean;
}

export interface RecordChangeInput {
  tenantId: string;
  environment: string;
  objectType: string;
  operation: 'create' | 'update' | 'delete';
  before?: Row | null;
  after?: Row | null;
}

function hashOf(payload: Row | null): string {
  if (!payload) return 'absent';
  const sorted = Object.keys(payload)
    .sort()
    .reduce<Row>((acc, k) => ({ ...acc, [k]: payload[k] }), {});
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function delegateFor(prisma: PromotionPrisma, adapter: ObjectAdapter): Delegate {
  // The Prisma delegate name comes from our own registry, never from input.
  const delegate = prisma[adapter.model] as Delegate | undefined;
  if (!delegate) throw new Error(`prisma client has no delegate '${adapter.model}'`);
  return delegate;
}

async function readProductionRow(
  prisma: PromotionPrisma,
  tenantId: string,
  adapter: ObjectAdapter,
  payload: Row
): Promise<Row | null> {
  return delegateFor(prisma, adapter).findFirst({
    where: { tenantId, ...naturalKey(adapter, payload) },
  });
}

async function resolveEnv(prisma: PromotionPrisma, tenantId: string, name: string): Promise<EnvironmentRow> {
  const envs = await ensureEnvironments(prisma, tenantId);
  const env = envs.find((e) => e.name === name);
  if (!env) throw new NotFoundError('environment', name);
  return env;
}

/** Record a metadata change in a non-production environment. */
export async function recordChange(prisma: PromotionPrisma, input: RecordChangeInput): Promise<Row> {
  const env = await resolveEnv(prisma, input.tenantId, input.environment);
  if (env.kind === 'production') {
    throw new PromotionRefusedError(
      `refusing to record a change directly in '${env.name}': production metadata changes only through a reviewed promotion`
    );
  }

  const adapter = adapterFor(input.objectType);
  const payload = input.operation === 'delete' ? input.before : input.after;
  if (!payload) {
    throw new ValidationError(
      `${input.objectType}: a ${input.operation} change needs ${input.operation === 'delete' ? 'before' : 'after'}`
    );
  }
  const key = keyString(adapter, payload);
  const current = await readProductionRow(prisma, input.tenantId, adapter, payload);

  const data: Row = {
    tenantId: input.tenantId,
    environmentId: env.id,
    objectType: adapter.type,
    objectKey: key,
    operation: input.operation,
    baseHash: hashOf(project(adapter, current)),
    status: 'pending',
  };
  // Json? columns reject a bare null in Prisma; omit the side that is absent.
  // The caller identifies the object. Only the server can supply an inverse.
  if (current && input.operation === 'create') throw new PromotionRefusedError('Object already exists. Stage an update instead.');
  if (!current && input.operation !== 'create') throw new PromotionRefusedError('Object no longer exists. Refresh before staging.');
  if (current) data.before = project(adapter, current);
  if (input.operation !== 'delete' && input.after) data.after = project(adapter, input.after);

  return prisma.metadataChange.create({ data: data as never });
}

/** The diff a reviewer reads: which objects move, and which fields inside them. */
export async function computeDiff(prisma: PromotionPrisma, tenantId: string, changes: Row[]): Promise<DiffEntry[]> {
  const entries: DiffEntry[] = [];
  for (const change of changes) {
    const adapter = adapterFor(String(change.objectType));
    const after = (change.after ?? null) as Row | null;
    const before = (change.before ?? null) as Row | null;
    const payload = after ?? before;
    if (!payload) continue;
    const current = await readProductionRow(prisma, tenantId, adapter, payload);
    const currentProjected = project(adapter, current);
    const nextProjected = project(adapter, after ?? null);

    const fields: DiffEntry['fields'] = [];
    // Which fields count as changed depends on the operation. An update only
    // speaks for the fields its payload carries: a field the sandbox payload
    // does not mention is left alone, not treated as cleared.
    const operation = String(change.operation);
    const fieldNames = new Set<string>(
      operation === 'update'
        ? Object.keys(nextProjected ?? {})
        : operation === 'delete'
          ? Object.keys(currentProjected ?? {})
          : [...Object.keys(currentProjected ?? {}), ...Object.keys(nextProjected ?? {})]
    );
    for (const field of fieldNames) {
      const from = currentProjected ? currentProjected[field] : undefined;
      const to = nextProjected ? nextProjected[field] : undefined;
      if (JSON.stringify(from) !== JSON.stringify(to)) fields.push({ field, from, to });
    }

    entries.push({
      objectType: adapter.type,
      objectKey: keyString(adapter, payload),
      operation: String(change.operation),
      existsInProduction: Boolean(current),
      changesObject: String(change.operation) === 'delete' ? Boolean(current) : fields.length > 0,
      fields,
      noop: String(change.operation) === 'delete' ? !current : fields.length === 0,
    });
  }
  return entries;
}

export interface RequestPromotionInput {
  tenantId: string;
  source: string;
  target?: string;
  requestedBy: string;
  changeIds?: string[];
}

/**
 * Extract field apiKeys referenced by a PageLayout's `sections` JSON.
 * Handles both string entries (`"region_tier"`) and object entries (`{ apiKey: "region_tier" }` / `{ field: "region_tier" }`).
 */
function extractSectionFieldKeys(sections: unknown): Set<string> {
  const keys = new Set<string>();
  if (!Array.isArray(sections)) return keys;
  for (const sec of sections) {
    if (!sec || typeof sec !== 'object') continue;
    const fields = (sec as Record<string, unknown>).fields;
    if (!Array.isArray(fields)) continue;
    for (const f of fields) {
      if (typeof f === 'string' && f.trim()) {
        keys.add(f.trim());
      } else if (f && typeof f === 'object') {
        const rec = f as Record<string, unknown>;
        const candidate = rec.apiKey ?? rec.field ?? rec.name;
        if (typeof candidate === 'string' && candidate.trim()) {
          keys.add(candidate.trim());
        }
      }
    }
  }
  return keys;
}

/**
 * Layout-Breakage Guard (v2.0 Engine 1 / Day 5):
 * Checks every `customField` deletion or deactivation (`isActive: false`) in a
 * promotion against active `PageLayout` sections and active `LayoutRule` triggers/actions,
 * taking into account any companion `pageLayout` or `layoutRule` updates/deletes
 * included in the SAME promotion. Returns a list of human-readable breaking references.
 */
export async function checkLayoutBreakageGuard(
  prisma: PromotionPrisma,
  tenantId: string,
  changes: Row[]
): Promise<string[]> {
  const removedFields: Array<{ entityType: string; apiKey: string }> = [];
  for (const change of changes) {
    if (String(change.objectType) !== 'customField') continue;
    const op = String(change.operation);
    const before = (change.before ?? null) as Row | null;
    const after = (change.after ?? null) as Row | null;
    const isDelete = op === 'delete';
    const isDeactivate = op === 'update' && after?.isActive === false;
    if (!isDelete && !isDeactivate) continue;

    const source = (isDelete ? before : after ?? before) ?? {};
    const entityType = typeof source.entityType === 'string' ? source.entityType.trim() : '';
    const apiKey = typeof source.apiKey === 'string' ? source.apiKey.trim() : '';
    if (entityType && apiKey) {
      removedFields.push({ entityType: entityType.toLowerCase(), apiKey });
    }
  }

  if (removedFields.length === 0) return [];

  const pageLayoutDelegate = prisma.pageLayout as Delegate | undefined;
  const layoutRuleDelegate = prisma.layoutRule as Delegate | undefined;
  const existingLayouts = pageLayoutDelegate?.findMany
    ? await pageLayoutDelegate.findMany({ where: { tenantId, isActive: true } })
    : [];
  const existingRules = layoutRuleDelegate?.findMany
    ? await layoutRuleDelegate.findMany({ where: { tenantId, isActive: true } })
    : [];

  // Overlay companion pageLayout changes in this same promotion.
  const layoutByKey = new Map<string, Row>();
  for (const l of existingLayouts) {
    const k = `${String(l.module ?? '').toLowerCase()}::${String(l.name ?? '')}`;
    layoutByKey.set(k, l);
  }
  for (const change of changes) {
    if (String(change.objectType) !== 'pageLayout') continue;
    const op = String(change.operation);
    const payload = ((op === 'delete' ? change.before : change.after ?? change.before) ?? {}) as Row;
    const k = `${String(payload.module ?? '').toLowerCase()}::${String(payload.name ?? '')}`;
    if (op === 'delete' || payload.isActive === false) {
      layoutByKey.delete(k);
    } else {
      layoutByKey.set(k, { ...(layoutByKey.get(k) ?? {}), ...payload, isActive: true });
    }
  }

  // Overlay companion layoutRule changes in this same promotion.
  const ruleByKey = new Map<string, Row>();
  for (const r of existingRules) {
    const k = `${String(r.layoutId ?? '')}::${String(r.name ?? '')}`;
    ruleByKey.set(k, r);
  }
  for (const change of changes) {
    if (String(change.objectType) !== 'layoutRule') continue;
    const op = String(change.operation);
    const payload = ((op === 'delete' ? change.before : change.after ?? change.before) ?? {}) as Row;
    const k = `${String(payload.layoutId ?? '')}::${String(payload.name ?? '')}`;
    if (op === 'delete' || payload.isActive === false) {
      ruleByKey.delete(k);
    } else {
      ruleByKey.set(k, { ...(ruleByKey.get(k) ?? {}), ...payload, isActive: true });
    }
  }

  const layoutModuleById = new Map<string, string>();
  for (const l of existingLayouts) {
    if (typeof l.id === 'string') {
      layoutModuleById.set(l.id, String(l.module ?? '').toLowerCase());
    }
  }

  const violations: string[] = [];

  for (const removed of removedFields) {
    for (const layout of layoutByKey.values()) {
      const mod = String(layout.module ?? '').toLowerCase();
      if (mod !== removed.entityType) continue;
      const fields = extractSectionFieldKeys(layout.sections);
      if (fields.has(removed.apiKey)) {
        violations.push(
          `PageLayout "${String(layout.name ?? 'unnamed')}" (${mod}) still renders field "${removed.apiKey}"`
        );
      }
    }

    for (const rule of ruleByKey.values()) {
      const layoutId = String(rule.layoutId ?? '');
      const ruleModule = layoutModuleById.get(layoutId);
      if (ruleModule && ruleModule !== removed.entityType) continue;

      const triggerMatches = String(rule.triggerField ?? '') === removed.apiKey;
      const actions = Array.isArray(rule.actions) ? rule.actions : [];
      const actionMatches = actions.some(
        (a) => a && typeof a === 'object' && String((a as Record<string, unknown>).target ?? '') === removed.apiKey
      );
      if (triggerMatches || actionMatches) {
        violations.push(
          `LayoutRule "${String(rule.name ?? 'unnamed')}" still references field "${removed.apiKey}"`
        );
      }
    }
  }

  return violations;
}

export async function requestPromotion(prisma: PromotionPrisma, input: RequestPromotionInput): Promise<Row> {
  const source = await resolveEnv(prisma, input.tenantId, input.source);
  if (source.kind === 'production') {
    throw new ValidationError('a promotion source must be a non-production environment');
  }
  const target = await resolveEnv(prisma, input.tenantId, input.target ?? PRODUCTION_ENV);
  if (target.kind !== 'production') {
    throw new ValidationError(`promotion target '${target.name}' is not a production environment`);
  }

  const where: Row = { tenantId: input.tenantId, environmentId: source.id, status: 'pending', promotionId: null };
  if (input.changeIds?.length) where.id = { in: input.changeIds };
  const changes = await prisma.metadataChange.findMany({ where, orderBy: { createdAt: 'asc' } });
  if (!changes.length) throw new PromotionRefusedError('nothing to promote: no pending changes in ' + source.name);

  if (input.changeIds && input.changeIds.length !== changes.length) {
    throw new PromotionRefusedError('Selection has changed. Refresh and select the pending changes again.');
  }
  const targets = new Set(changes.map(c => JSON.stringify([c.objectType, c.objectKey])));
  if (targets.size !== changes.length) throw new PromotionRefusedError('Select one change per object for this promotion.');
  const diff = await computeDiff(prisma, input.tenantId, changes);
  if (diff.every((d) => d.noop)) {
    throw new PromotionRefusedError('nothing to promote: every pending change is already what production holds');
  }

  const layoutBreakages = await checkLayoutBreakageGuard(prisma, input.tenantId, changes);
  if (layoutBreakages.length > 0) {
    throw new PromotionRefusedError(
      `layout-breakage guard refused promotion: ${layoutBreakages.join('; ')}. Update or remove referencing layouts/rules in the same promotion.`,
      { code: 'LAYOUT_BREAKAGE_GUARD', violations: layoutBreakages }
    );
  }

  return prisma.$transaction(async tx => {
    const promotion = await tx.metadataPromotion.create({
      data: {
        tenantId: input.tenantId,
        sourceEnvironment: source.name,
        targetEnvironment: target.name,
        status: 'requested',
        diff: diff as never,
        changeIds: changes.map((c) => String(c.id)),
        requestedBy: input.requestedBy,
      },
    });

    const claim = await tx.metadataChange.updateMany({
      where: { ...where, tenantId: input.tenantId, id: { in: changes.map((c) => String(c.id)) } },
      data: { promotionId: String(promotion.id) },
    });

    if (claim.count !== changes.length) throw new PromotionRefusedError('Selection already submitted. Refresh and try again.');
    return promotion;
  });
}

export async function getPromotion(prisma: PromotionPrisma, tenantId: string, id: string): Promise<Row> {
  const promotion = await prisma.metadataPromotion.findFirst({ where: { tenantId, id } });
  if (!promotion) throw new NotFoundError('promotion', id);
  return promotion;
}

export async function listPromotions(prisma: PromotionPrisma, tenantId: string, status?: string): Promise<Row[]> {
  return prisma.metadataPromotion.findMany({
    where: status ? { tenantId, status } : { tenantId },
    orderBy: { requestedAt: 'desc' },
    take: 100,
  });
}

/** A promotion is reviewed by someone else. The requester cannot approve it. */
export async function approvePromotion(
  prisma: PromotionPrisma,
  tenantId: string,
  id: string,
  approver: string
): Promise<Row> {
  const promotion = await getPromotion(prisma, tenantId, id);
  if (promotion.status !== 'requested') {
    throw new PromotionRefusedError(`promotion ${id} is '${String(promotion.status)}', not 'requested'`);
  }
  if (!approver) throw new ValidationError('an approver identity is required');
  if (approver === promotion.requestedBy) {
    throw new PromotionRefusedError('the requester cannot approve their own promotion; a second person must review it');
  }
  return prisma.metadataPromotion.update({
    where: { id },
    data: { status: 'approved', approvedBy: approver, approvedAt: new Date() },
  });
}

export async function rejectPromotion(
  prisma: PromotionPrisma,
  tenantId: string,
  id: string,
  rejector: string,
  reason: string
): Promise<Row> {
  const promotion = await getPromotion(prisma, tenantId, id);
  if (promotion.status !== 'requested') {
    throw new PromotionRefusedError(`promotion ${id} is '${String(promotion.status)}', not 'requested'`);
  }
  await prisma.metadataChange.updateMany({
    where: { tenantId, promotionId: id, status: 'pending' },
    data: { promotionId: null },
  });
  return prisma.metadataPromotion.update({
    where: { id },
    data: { status: 'rejected', rejectedBy: rejector, rejectedAt: new Date(), rejectionReason: reason },
  });
}

async function applyEntry(
  prisma: PromotionPrisma,
  tenantId: string,
  adapter: ObjectAdapter,
  payload: Row,
  operation: string
): Promise<void> {
  const delegate = delegateFor(prisma, adapter);
  const key = naturalKey(adapter, payload);
  if (operation === 'delete') {
    await delegate.deleteMany({ where: { tenantId, ...key } });
    return;
  }
  const writable = project(adapter, payload) ?? {};
  const createData = { ...writable, tenantId } as Row;
  const updateData = { ...writable } as Row;
  delete updateData.tenantId;

  if (adapter.compoundKey) {
    await delegate.upsert({
      // Prisma addresses a compound unique index by its generated name, which the
      // registry carries next to the key fields.
      where: { [adapter.compoundKey]: { ...key, tenantId } } as never,
      create: createData as never,
      update: updateData as never,
    });
    return;
  }

  const existing = await delegate.findFirst({ where: { tenantId, ...key } });
  if (existing && typeof existing.id === 'string') {
    await delegate.update({ where: { id: existing.id }, data: updateData as never });
  } else {
    await delegate.create({ data: createData as never });
  }
}

/** Apply an approved promotion to production, refusing if production drifted. */
export async function applyPromotion(
  prisma: PromotionPrisma,
  tenantId: string,
  id: string,
  actor: string
): Promise<Row> {
  const promotion = await getPromotion(prisma, tenantId, id);
  if (promotion.status !== 'approved') {
    throw new PromotionRefusedError(
      `promotion ${id} is '${String(promotion.status)}': only an approved promotion can be applied`
    );
  }
  const changeIds = (promotion.changeIds as string[]) ?? [];
  const changes = await prisma.metadataChange.findMany({
    where: { tenantId, id: { in: changeIds } },
    orderBy: { createdAt: 'asc' },
  });

  // Drift: production changed since the diff was reviewed.
  const drifted: string[] = [];
  for (const change of changes) {
    const adapter = adapterFor(String(change.objectType));
    const payload = (change.after ?? change.before) as Row | null;
    if (!payload) continue;
    const current = await readProductionRow(prisma, tenantId, adapter, payload);
    if (hashOf(project(adapter, current)) !== String(change.baseHash ?? 'absent')) {
      drifted.push(`${adapter.type}:${String(change.objectKey)}`);
    }
  }
  if (drifted.length) {
    throw new PromotionRefusedError(
      `production changed since this promotion was reviewed; refusing to apply over it: ${drifted.join(', ')}. ` +
        'Request a fresh promotion.'
    );
  }

  const layoutBreakages = await checkLayoutBreakageGuard(prisma, tenantId, changes);
  if (layoutBreakages.length > 0) {
    throw new PromotionRefusedError(
      `layout-breakage guard refused apply: ${layoutBreakages.join('; ')}.`,
      { code: 'LAYOUT_BREAKAGE_GUARD', violations: layoutBreakages }
    );
  }

  if (!changes.length || changes.length !== changeIds.length) throw new PromotionRefusedError('Missing promotion changes.');
  await prisma.$transaction(async (tx) => {
    for (const change of changes) {
      const adapter = adapterFor(String(change.objectType));
      const payload = (change.after ?? change.before) as Row | null;
      if (!payload) continue;
      // Recheck within the write transaction. Never trust legacy rollback
      // material that does not match the original production fingerprint.
      const current = project(adapter, await readProductionRow(tx, tenantId, adapter, payload));
      if (hashOf(current) !== change.baseHash || (change.operation === 'create') !== !current) {
        throw new PromotionRefusedError('Production changed. Request a fresh promotion.');
      }
      await applyEntry(tx, tenantId, adapter, payload, String(change.operation));
      const published = project(adapter, await readProductionRow(tx, tenantId, adapter, payload));
      const saved = await tx.metadataChange.updateMany({
        where: { tenantId, id: { in: [change.id] }, status: 'pending', promotionId: id },
        data: { ...(current && { before: current }), ...(published && { after: published }), status: 'promoted' },
      });
      if (saved.count !== 1) throw new PromotionRefusedError('Change was withdrawn or already published.');
    }
    await tx.metadataPromotion.update({
      where: { id },
      data: { status: 'applied', appliedAt: new Date(), appliedBy: actor, rejectedBy: null },
    });
  }, { isolationLevel: 'Serializable' });

  return getPromotion(prisma, tenantId, id);
}

/** Undo an applied promotion: put the previous values back. */
export async function revertPromotion(
  prisma: PromotionPrisma,
  tenantId: string,
  id: string,
  actor: string
): Promise<Row> {
  const promotion = await getPromotion(prisma, tenantId, id);
  if (promotion.status !== 'applied') {
    throw new PromotionRefusedError(`promotion ${id} is '${String(promotion.status)}': only an applied promotion can be reverted`);
  }
  const changeIds = (promotion.changeIds as string[]) ?? [];
  const changes = await prisma.metadataChange.findMany({
    where: { tenantId, id: { in: changeIds } },
    orderBy: { createdAt: 'desc' },
  });

  if (!changes.length || changes.length !== changeIds.length) throw new PromotionRefusedError('Missing promotion changes.');
  await prisma.$transaction(async (tx) => {
    for (const change of changes) {
      const adapter = adapterFor(String(change.objectType));
      const before = change.before as Row | null;
      const after = change.after as Row | null;
      const payload = (after ?? before) as Row | null;
      if (!payload) continue;
      const live = project(adapter, await readProductionRow(tx, tenantId, adapter, payload));
      const expected = change.operation === 'delete' ? null : after;
      if (change.status !== 'promoted' || change.promotionId !== id || hashOf(live) !== hashOf(expected) ||
          hashOf(before) !== change.baseHash || (change.operation === 'create') !== !before) {
        throw new PromotionRefusedError('Cannot restore safely. Production changed or the previous version is unavailable.');
      }
      if (!before) {
        // The promotion created the object; reverting removes it.
        await delegateFor(tx, adapter).deleteMany({ where: { tenantId, ...naturalKey(adapter, payload) } });
      } else {
        await applyEntry(tx, tenantId, adapter, before, 'update');
      }
    }
    await tx.metadataChange.updateMany({
      where: { tenantId, id: { in: changeIds } },
      data: { status: 'reverted' },
    });
    await tx.metadataPromotion.update({
      where: { id },
      data: { status: 'reverted', revertedAt: new Date(), revertedBy: actor },
    });
  }, { isolationLevel: 'Serializable' });

  return getPromotion(prisma, tenantId, id);
}

/** Throw away staged changes that were never promoted. */
export async function discardChanges(
  prisma: PromotionPrisma,
  tenantId: string,
  environment: string,
  // Recorded by the route's audit log; the change rows keep only their status.
  _actor: string,
  changeIds?: string[]
): Promise<{ discarded: number }> {
  const env = await resolveEnv(prisma, tenantId, environment);
  if (env.kind === 'production') throw new PromotionRefusedError('production has no staged changes to discard');
  const result = await prisma.metadataChange.updateMany({
    where: { tenantId, environmentId: env.id, status: 'pending', promotionId: null,
      ...(changeIds ? { id: { in: changeIds } } : {}) },
    data: { status: 'discarded' },
  });
  return { discarded: result.count };
}
