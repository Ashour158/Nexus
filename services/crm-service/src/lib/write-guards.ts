import type { CrmPrisma } from '../prisma.js';
import { ValidationError } from '@nexus/service-utils';
import { validateRecord } from './validation-rules.js';
import { governanceFailClosed, GovernanceUnavailableError } from './governance-mode.js';

/**
 * Additive, FAIL-SAFE write guards for the authoritative CRM write paths.
 *
 * Every function in this module is designed so that — with no configured
 * ValidationRule / FieldPermission rows, or on ANY internal error — the caller
 * behaves EXACTLY as it did before these guards existed. Guards never throw on
 * their own bugs; the only intentional throw is a clean {@link ValidationError}
 * (HTTP 422) raised when a genuinely-active validation rule fails.
 */

/**
 * Enforce active ValidationRule rows for an entity on a create/update write.
 *
 * FAIL-OPEN contract:
 *  - If there are NO active rules for the tenant+objectType → allow (return).
 *  - If rule evaluation THROWS for any reason → allow (log + return). We never
 *    block a save because our own evaluation broke.
 *  - Only when there is >= 1 active rule AND it genuinely fails do we throw a
 *    422 ValidationError.
 *
 * @param prisma      tenant-scoped CRM prisma client
 * @param tenantId    caller tenant
 * @param objectType  canonical entity key: 'lead' | 'deal' | 'account' | 'contact'
 * @param record      the flattened candidate record (post-merge for updates)
 */
export async function enforceValidationRules(
  prisma: CrmPrisma,
  tenantId: string,
  objectType: string,
  record: Record<string, unknown>
): Promise<void> {
  let result: { valid: boolean; errors: string[] };
  try {
    result = await validateRecord(prisma, tenantId, objectType, record);
  } catch (err) {
    if (governanceFailClosed()) throw new GovernanceUnavailableError('validation-rules');
    // Evaluation failure must NEVER block a save. Fail-open + log.
    // eslint-disable-next-line no-console
    console.warn(
      `[write-guards] validation rule evaluation failed for ${objectType}; allowing save (fail-open)`,
      err
    );
    return;
  }

  if (!result.valid && result.errors.length > 0) {
    throw new ValidationError(
      result.errors[0] ?? 'Validation failed',
      { objectType, errors: result.errors }
    );
  }
}

/**
 * Build the candidate record for an UPDATE by merging the persisted row with
 * the incoming partial patch. Validation rules must see the record as it WILL
 * be after the write, not just the changed keys.
 */
export function mergeForValidation(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * FieldPermission-aware write filtering.
 *
 * Field-Level Security is DEFAULT-ALLOW and evaluated per the caller's roles:
 * for a given (tenant, module, field), we look only at the FieldPermission rows
 * whose `roleName` is one of the caller's roles. A field is editable if ANY such
 * row has `canEdit: true` (most-permissive-role-wins); it is blocked only when
 * matching rows exist AND all of them set `canEdit: false`. Fields the caller
 * may not write are STRIPPED from the update payload (never a hard failure), so
 * the rest of the save proceeds.
 *
 * FAIL-OPEN contract:
 *  - `roles` undefined  → no role context supplied → no restriction (return input untouched).
 *  - No FieldPermission rows matching the caller's roles → no restriction.
 *  - Any error during lookup/evaluation → no restriction (log + return input untouched).
 *  - A field with NO matching FieldPermission row is always allowed.
 *
 * `objectType` is the canonical module key ('account' | 'contact' | 'deal' | 'lead').
 *
 * @returns the (possibly reduced) set of update keys that are permitted, plus
 *          the list of stripped field names for optional logging.
 */
export async function applyFieldPermissions<T extends Record<string, unknown>>(
  prisma: CrmPrisma,
  tenantId: string,
  objectType: string,
  update: T,
  roles: string[] | undefined
): Promise<{ update: T; stripped: string[] }> {
  // No role context => cannot evaluate => fail-open (identical to today).
  if (roles === undefined) return { update, stripped: [] };

  try {
    const roleSet = new Set(roles);
    // Admin roles are never restricted by field permissions.
    if (roleSet.has('ADMIN') || roleSet.has('SUPER_ADMIN')) {
      return { update, stripped: [] };
    }

    const perms = await prisma.fieldPermission.findMany({
      where: { tenantId, module: objectType, roleName: { in: roles }, deletedAt: null },
      select: { field: true, canEdit: true },
    });

    // No rows matching the caller's roles => no restriction (fail-open).
    if (perms.length === 0) return { update, stripped: [] };

    // A field is editable if ANY matching role row allows it.
    const editableByField = new Map<string, boolean>();
    for (const p of perms) {
      editableByField.set(p.field, (editableByField.get(p.field) ?? false) || p.canEdit);
    }

    const next = { ...update } as T;
    const stripped: string[] = [];
    for (const field of Object.keys(update)) {
      if (!editableByField.has(field)) continue; // no rule for this field => allowed
      if (!editableByField.get(field)) {
        delete (next as Record<string, unknown>)[field];
        stripped.push(field);
      }
    }

    if (stripped.length > 0) {
      // eslint-disable-next-line no-console
      console.info(
        `[write-guards] stripped ${stripped.length} field(s) on ${objectType} update due to FieldPermission: ${stripped.join(', ')}`
      );
    }
    return { update: next, stripped };
  } catch (err) {
    if (governanceFailClosed()) throw new GovernanceUnavailableError('field-permissions');
    // Any failure => fail-open (behave as if no permissions configured).
    // eslint-disable-next-line no-console
    console.warn(
      `[write-guards] field permission evaluation failed for ${objectType}; allowing all writes (fail-open)`,
      err
    );
    return { update, stripped: [] };
  }
}

// Nested DTOs and top-level records must hide the same representations.
function includeDerivedFields(objectType: string, blocked: Set<string>) {
  if (objectType !== 'contact' && objectType !== 'lead') return;
  if (blocked.has('phone')) blocked.add('phoneRaw').add('phoneE164').add('phoneHash');
  if (blocked.has('mobile')) blocked.add('mobileE164').add('mobileHash');
  if (blocked.has('email')) blocked.add('emailHash').add('emails');
}

/**
 * FieldPermission-aware READ masking — the read-path mirror of
 * {@link applyFieldPermissions}.
 *
 * Field-Level Security is DEFAULT-ALLOW and evaluated per the caller's roles:
 * for a given (tenant, module, field), we look only at the FieldPermission rows
 * whose `roleName` is one of the caller's roles. A field is readable if ANY such
 * row has `canRead: true` (most-permissive-role-wins); it is masked only when
 * matching rows exist AND all of them set `canRead: false`. Masked fields are
 * OMITTED from the returned object (their values never reach the client).
 * Objects are shallow-cloned; the input is not mutated. Relation/nested objects
 * are left as-is (only top-level scalar keys matching a row are considered).
 *
 * FAIL-OPEN contract (mirrors the write path, but errs toward NOT blanking the
 * UI — a masking outage should degrade to showing data, not to an empty screen):
 *  - `roles` undefined  → no role context → no masking (return input untouched).
 *  - No FieldPermission rows matching the caller's roles → no masking.
 *  - ADMIN / SUPER_ADMIN callers are never masked.
 *  - Deal policy failures and strict governance deny access on lookup errors.
 *  - A field with NO matching FieldPermission row is always readable.
 *
 * @param prisma      tenant-scoped CRM prisma client
 * @param tenantId    caller tenant
 * @param objectType  canonical entity key: 'lead' | 'deal' | 'account' | 'contact'
 * @param records     a single record or an array of records to mask
 * @param roles       the caller's roles (from the JWT)
 * @returns the masked record(s), same cardinality as the input.
 */
export async function maskFieldPermissions<T extends Record<string, unknown>>(
  prisma: CrmPrisma,
  tenantId: string,
  objectType: string,
  records: T | T[],
  roles: string[] | undefined
): Promise<T | T[]> {
  const isArray = Array.isArray(records);
  const list = (isArray ? records : [records]) as T[];

  // No role context => cannot evaluate => fail-open (identical to today).
  if (roles === undefined) return records;
  if (list.length === 0) return records;

  try {
    const roleSet = new Set(roles);
    // Admin roles are never restricted by field permissions.
    if (roleSet.has('ADMIN') || roleSet.has('SUPER_ADMIN')) {
      return records;
    }

    const perms = await prisma.fieldPermission.findMany({
      where: { tenantId, module: objectType, roleName: { in: roles }, deletedAt: null },
      select: { field: true, canRead: true },
    });

    // No rows matching the caller's roles => no restriction (fail-open).
    if (perms.length === 0) return records;

    // A field is readable if ANY matching role row allows it; blocked only when
    // matching rows exist and every one of them denies read.
    const readableByField = new Map<string, boolean>();
    for (const p of perms) {
      readableByField.set(p.field, (readableByField.get(p.field) ?? false) || p.canRead);
    }
    const blockedFields = new Set<string>();
    for (const [field, readable] of readableByField) {
      if (!readable) blockedFields.add(field);
    }

    if (blockedFields.size === 0) return records;

    includeDerivedFields(objectType, blockedFields);
    const masked = list.map((row) => {
      const next = { ...row } as Record<string, unknown>;
      for (const field of blockedFields) {
        if (field in next) delete next[field];
      }
      if (blockedFields.has('email') && blockedFields.has('emails') && 'emails' in row) {
        next.emails = [];
      }
      return next as T;
    });

    return (isArray ? masked : masked[0]) as T | T[];
  } catch (err) {
    if (objectType === 'deal' || governanceFailClosed()) throw new GovernanceUnavailableError('field-read-masking');
    // Any failure => fail-open (behave as if no permissions configured). We log
    // so masking outages are visible, but we DO NOT blank the UI.
    // eslint-disable-next-line no-console
    console.warn(
      `[write-guards] field read-masking failed for ${objectType}; returning unmasked (fail-open)`,
      err
    );
    return records;
  }
}

/**
 * Fields a SYSTEM writer must not touch.
 *
 * Enrichment, imports and automations write on behalf of nobody: there is no
 * caller role to evaluate FieldPermission against. The safe reading is the union
 * of every restriction the tenant has configured for the module — if ANY role is
 * denied edit or denied read on a field, a background writer leaves that field
 * alone. Populating a field that a role cannot see would push vendor data into a
 * restricted column, and that disclosure cannot be undone by a later delete.
 *
 * FAIL-CLOSED, deliberately, unlike its siblings above: a UI write that fails
 * open keeps the product usable, while a background job that fails open writes
 * into columns it cannot prove are unrestricted. There is no user waiting on an
 * enrichment job, so refusing to write and recording why is the cheap mistake.
 *
 * @throws GovernanceUnavailableError when the permission rows cannot be read.
 */
export async function getSystemWriteBlockedFields(
  prisma: CrmPrisma,
  tenantId: string,
  objectType: string
): Promise<Set<string>> {
  let perms: Array<{ field: string; canEdit: boolean; canRead: boolean }>;
  try {
    perms = await prisma.fieldPermission.findMany({
      where: { tenantId, module: objectType, deletedAt: null },
      select: { field: true, canEdit: true, canRead: true },
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[write-guards] cannot read FieldPermission rows for a system write; refusing', err);
    throw new GovernanceUnavailableError('field-permissions');
  }

  const blocked = new Set<string>();
  for (const perm of perms) {
    if (!perm.canEdit || !perm.canRead) blocked.add(perm.field);
  }
  return blocked;
}

/**
 * Returns the set of field names the caller may NOT read for `objectType`,
 * using the exact same DEFAULT-ALLOW, most-permissive-role-wins evaluation as
 * {@link maskFieldPermissions}. This is the companion helper for surfaces that
 * present field-keyed data (e.g. the field-change history timeline) and need to
 * FILTER by field name rather than delete keys off an object.
 *
 * FAIL-OPEN contract (identical to the read-mask):
 *  - `roles` undefined            → empty set (no restriction).
 *  - ADMIN / SUPER_ADMIN callers  → empty set.
 *  - No matching FieldPermission rows → empty set.
 *  - Deal policy failures and strict governance deny access on lookup errors.
 */
export async function getReadBlockedFields(
  prisma: CrmPrisma,
  tenantId: string,
  objectType: string,
  roles: string[] | undefined
): Promise<Set<string>> {
  const blocked = new Set<string>();
  if (roles === undefined) return blocked;
  try {
    const roleSet = new Set(roles);
    if (roleSet.has('ADMIN') || roleSet.has('SUPER_ADMIN')) return blocked;

    const perms = await prisma.fieldPermission.findMany({
      where: { tenantId, module: objectType, roleName: { in: roles }, deletedAt: null },
      select: { field: true, canRead: true },
    });
    if (perms.length === 0) return blocked;

    const readableByField = new Map<string, boolean>();
    for (const p of perms) {
      readableByField.set(p.field, (readableByField.get(p.field) ?? false) || p.canRead);
    }
    for (const [field, readable] of readableByField) {
      if (!readable) blocked.add(field);
    }
    includeDerivedFields(objectType, blocked);
    return blocked;
  } catch (err) {
    if (objectType === 'deal' || governanceFailClosed()) throw new GovernanceUnavailableError('field-read-masking');
    // eslint-disable-next-line no-console
    console.warn(
      `[write-guards] read-blocked-fields eval failed for ${objectType}; returning none (fail-open)`,
      err
    );
    return blocked;
  }
}

/** Validate the caller's own inputs before defaults and derived fields are added. */
export async function requireEditableInput(prisma: CrmPrisma, tenantId: string, module: string,
  roles: string[], input: unknown) {
  if (!input || typeof input !== 'object' || roles.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN')) return;
  const fields = Object.keys(input);
  if (!fields.length) return;
  const rules = await prisma.fieldPermission.findMany({
    where: { tenantId, module, roleName: { in: roles }, deletedAt: null, field: { in: fields } },
    select: { field: true, canEdit: true },
  });
  const blocked = rules.filter(rule => !rule.canEdit && !rules.some(other => other.field === rule.field && other.canEdit));
  if (blocked.length) throw new ValidationError('Your role cannot set these fields: ' + [...new Set(blocked.map(rule => rule.field))].join(', '));
}
