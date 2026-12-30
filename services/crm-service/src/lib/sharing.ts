import type { CrmPrisma } from '../prisma.js';
import type { JwtPayload } from '@nexus/shared-types';
import { isTenantScopedClient, NexusError, resolveRecordScope } from '@nexus/service-utils';

/**
 * Record-level access control — Org-Wide Defaults + Sharing Rules + Manual
 * Sharing (Zoho's "Data Sharing Settings").
 *
 * DESIGN: FAIL-CLOSED.
 *  - A (tenant, module) with NO OrgWideDefault row takes
 *    {@link DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED}, which is PRIVATE, not
 *    public. The
 *    owner, an admin, a caller with hierarchy access over the owner, a manual
 *    share, or a matching sharing rule still gets through; nobody else does.
 *    Absence of configuration is not permission, so a tenant that never opened
 *    the sharing screen cannot read its colleagues' records by default.
 *  - Any error while resolving access THROWS {@link SharingCheckUnavailableError}
 *    and the request fails. Returning "allow" on a broken check is how an
 *    access-control system reports success while leaking: every caller uses this
 *    as a gate, so a transient database error used to make the check disappear.
 *  - The way existing tenants keep working is data, not code: migration
 *    20261211200000_sharing_fail_closed_backfill writes an explicit
 *    PUBLIC_READ_WRITE OrgWideDefault row for every tenant that already has
 *    records, in every module. Today's visibility becomes a row an admin can see
 *    and change instead of an absence nobody can see.
 *
 * SUPER_ADMIN / ADMIN always bypass. The record owner always has full access.
 */

export type SharingModule = 'account' | 'contact' | 'deal' | 'lead' | 'activity';
export type AccessMode = 'read' | 'write';

const ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);

/**
 * What an unconfigured (tenant, module) means: no OrgWideDefault row exists for it.
 *
 * PRIVATE is a deliberate product default, not a fallthrough. A new tenant starts
 * closed: only the record's owner, an admin, a caller with hierarchy access over
 * the owner, a manual share, or a matching sharing rule gets through. The
 * asymmetry is the reason. A team that starts closed and opens a module in ten
 * seconds loses nothing; a team that starts open and does not notice has already
 * shown records to a colleague who should not have seen them, and no screen
 * undoes that.
 *
 * WHERE IT IS CHANGED: an admin sets a default per module on Settings -> Data
 * sharing (POST /api/v1/crm/sharing/org-defaults), which writes the row this
 * constant stands in for. Existing tenants were not closed underneath themselves:
 * migration 20261211200000_sharing_fail_closed_backfill wrote each of them an
 * explicit PUBLIC_READ_WRITE row, so today's visibility is a row an admin can
 * read and edit rather than an absence nobody can see.
 *
 * THE POST-LAUNCH ALTERNATIVE, deliberately not done this week: seed
 * PUBLIC_READ_WRITE rows at tenant provisioning, so a new tenant starts open by
 * an explicit row rather than by this default. That changes tenant creation,
 * which the launch depends on, and this week has no room for it.
 */
export const DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED = 'PRIVATE';


/** Minimal record shape the resolver needs. Extra fields are ignored. */
export interface AccessibleRecord {
  id?: string;
  ownerId?: string | null;
  territoryId?: string | null;
  [key: string]: unknown;
}

/** An OrgWideDefault row as the decision needs it. */
export interface OrgWideDefaultRow {
  accessLevel: string;
  grantHierarchyAccess: boolean;
}

/** A SharingRule row as the decision needs it. */
export interface SharingRuleRow {
  sourceType: string;
  sourceValue: string;
  targetType: string;
  targetValue: string;
  accessLevel: string;
}

/** A ManualShare row as the decision needs it. */
export interface ManualShareRow {
  recordId: string;
  granteeType: string;
  granteeId: string;
  accessLevel: string;
}

/**
 * Everything a decision needs, loaded once per request or per list page.
 * `shares` is keyed by record id so a list of 50 records costs one query, not 50.
 */
export interface SharingContext {
  owd: OrgWideDefaultRow | null;
  rules: readonly SharingRuleRow[];
  shares: ReadonlyMap<string, readonly ManualShareRow[]>;
}

/**
 * Raised when we could not determine whether a caller may access a record.
 *
 * Callers MUST NOT treat this as a reason to skip the check: the request fails.
 */
export class SharingCheckUnavailableError extends NexusError {
  constructor(module: string, cause: unknown) {
    // A NexusError, so the status it declares actually reaches the client: the
    // global handler builds its structured envelope only for NexusError and only
    // honours a statusCode in the 4xx range otherwise, so a plain Error carrying
    // 503 was rendered as 500 INTERNAL_ERROR - the refusal existed in the code
    // and read as an unexplained server fault over HTTP.
    super('GOVERNANCE_UNAVAILABLE', `Could not determine sharing access for ${module}`, 503);
    this.name = 'SharingCheckUnavailableError';
    this.cause = cause;
  }
}

/**
 * Load the OrgWideDefault, the active sharing rules and the manual shares for
 * `recordIds` in one pass. FAIL-CLOSED: throws rather than returning an empty
 * context, because an empty context is indistinguishable from "nothing is
 * shared" and would read as a denial only by luck.
 */
export async function loadSharingContext(
  prisma: CrmPrisma,
  tenantId: string,
  module: SharingModule,
  recordIds: readonly string[]
): Promise<SharingContext> {
  // A tenant-scoped delegate normally opens a transaction for each query.
  // Bind the tenant once for the complete policy lookup. An existing
  // transaction client already has its binding and must never open another.
  try {
    if (isTenantScopedClient(prisma)) {
      return await prisma.$transaction(tx =>
        readSharingContext(tx as unknown as CrmPrisma, tenantId, module, recordIds));
    }
    return await readSharingContext(prisma, tenantId, module, recordIds);
  } catch (err) {
    throw new SharingCheckUnavailableError(module, err);
  }
}

async function readSharingContext(
  prisma: CrmPrisma,
  tenantId: string,
  module: SharingModule,
  recordIds: readonly string[]
): Promise<SharingContext> {
  const [owd, rules, shares] = await Promise.all([
    prisma.orgWideDefault.findFirst({
      where: { tenantId, module },
      select: { accessLevel: true, grantHierarchyAccess: true },
    }),
    prisma.sharingRule.findMany({
      where: { tenantId, module, isActive: true },
      select: {
        sourceType: true,
        sourceValue: true,
        targetType: true,
        targetValue: true,
        accessLevel: true,
      },
    }),
    recordIds.length === 0
      ? Promise.resolve([])
      : prisma.manualShare.findMany({
          where: { tenantId, module, recordId: { in: [...recordIds] } },
          select: { recordId: true, granteeType: true, granteeId: true, accessLevel: true },
        }),
  ]);
  const byRecord = new Map<string, ManualShareRow[]>();
  for (const share of shares as ManualShareRow[]) {
    const bucket = byRecord.get(share.recordId);
    if (bucket) bucket.push(share);
    else byRecord.set(share.recordId, [share]);
  }
  return { owd: owd ?? null, rules: rules as SharingRuleRow[], shares: byRecord };
}

/** accessLevel string ⇒ does it satisfy the requested mode? */
function levelGrants(accessLevel: string | null | undefined, mode: AccessMode): boolean {
  if (!accessLevel) return false;
  switch (accessLevel) {
    case 'PUBLIC_READ_WRITE':
    case 'READ_WRITE':
      return true;
    case 'PUBLIC_READ':
    case 'READ':
      return mode === 'read';
    case 'PRIVATE':
    default:
      return false;
  }
}

/** Does a sharing rule's `target` identify the current caller? */
function targetMatchesCaller(targetType: string, targetValue: string, jwt: JwtPayload): boolean {
  const roles = jwt.roles ?? [];
  switch (targetType) {
    case 'ROLE':
      return roles.includes(targetValue);
    case 'USER':
    case 'OWNER':
      return jwt.sub === targetValue;
    // GROUP / TERRITORY targets require group membership we cannot resolve here.
    // Fail-closed on the TARGET so an unresolvable rule never grants access.
    default:
      return false;
  }
}

/** Does a sharing rule's `source` cover the record being accessed? */
function sourceMatchesRecord(sourceType: string, sourceValue: string, record: AccessibleRecord): boolean {
  switch (sourceType) {
    case 'ALL': return sourceValue === 'account';
    case 'OWNER':
    case 'USER':
      return record.ownerId === sourceValue;
    case 'TERRITORY':
      return record.territoryId != null && record.territoryId === sourceValue;
    // ROLE / GROUP source: we cannot resolve the OWNER's role/group membership
    // from here, so we treat the source as matching (permissive on SOURCE only).
    // Access is still gated by the strict TARGET match above, so this widens the
    // set of records a correctly-targeted caller sees — the admin's intent.
    case 'ROLE':
    case 'GROUP':
      return true;
    default:
      return false;
  }
}

function hasManualGrant(
  context: SharingContext, jwt: JwtPayload, recordId: string, mode: AccessMode
): boolean {
  return (context.shares.get(recordId) ?? []).some(share =>
    ((share.granteeType === 'USER' && share.granteeId === jwt.sub) ||
      (share.granteeType === 'ROLE' && (jwt.roles ?? []).includes(share.granteeId))) &&
    levelGrants(share.accessLevel, mode));
}

/** Match the account list's ownership predicate. Only explicit shares extend
 * own/team scope. Apply normal sharing rules within scope using the same lookup. */
export async function canReadAccountDetail(
  prisma: CrmPrisma, jwt: JwtPayload, record: AccessibleRecord, subordinateIds?: ReadonlySet<string>
): Promise<boolean> {
  const scope = resolveRecordScope(jwt.permissions ?? [], 'accounts:read');
  if (!scope || !record.id) return false;
  const context = await loadSharingContext(prisma, jwt.tenantId, 'account', [record.id]);
  const inScope = scope === 'all' || record.ownerId === jwt.sub ||
    (scope === 'team' && !!record.ownerId && subordinateIds?.has(record.ownerId));
  if (!inScope) return hasManualGrant(context, jwt, record.id, 'read');
  return decideAccess(context, jwt, record, 'read', subordinateIds);
}

/**
 * The decision, with no I/O: given a loaded context, can `jwt` access `record`
 * at `mode`? Order:
 *  1. ADMIN / SUPER_ADMIN                        → allow
 *  2. record owner                               → allow (full)
 *  3. hierarchy (OWD.grantHierarchyAccess, owner ∈ subordinateIds) → allow
 *  4. ManualShare granting the level             → allow
 *  5. any active SharingRule granting the needed level → allow (additive, so it
 *     applies with or without an OrgWideDefault row)
 *  6. OrgWideDefault: none ⇒ DENY (fail-closed);
 *       PUBLIC_READ_WRITE ⇒ allow; PUBLIC_READ ⇒ allow read; PRIVATE ⇒ deny
 *  7. otherwise                                  → deny
 */
export function decideAccess(
  context: SharingContext,
  jwt: JwtPayload,
  record: AccessibleRecord,
  mode: AccessMode,
  subordinateIds?: ReadonlySet<string>
): boolean {
  // This boundary precedes admin, hierarchy, manual shares and public defaults.
  if (record.entityType === 'COACHING') return record.ownerId === jwt.sub;
  const roles = jwt.roles ?? [];
  if (roles.some((r) => ADMIN_ROLES.has(r))) return true;

  if (record.ownerId && record.ownerId === jwt.sub) return true;

  // Manager hierarchy access: a manager sees and edits a subordinate's records
  // when the module grants hierarchy access. No OWD row means no configuration,
  // and the default for that is the historical one: hierarchy applies.
  const hierarchyEnabled = context.owd ? context.owd.grantHierarchyAccess : true;
  if (hierarchyEnabled && subordinateIds && record.ownerId && subordinateIds.has(record.ownerId)) {
    return true;
  }

  if (record.id && hasManualGrant(context, jwt, record.id, mode)) return true;

  // Sharing rules are additive grants: they apply whether or not the module has
  // an OrgWideDefault row, which is how a tenant that configured only a rule
  // gets that rule.
  for (const rule of context.rules) {
    if (!levelGrants(rule.accessLevel, mode)) continue;
    if (!targetMatchesCaller(rule.targetType, rule.targetValue, jwt)) continue;
    if (!sourceMatchesRecord(rule.sourceType, rule.sourceValue, record)) continue;
    return true;
  }

  // No OrgWideDefault row ⇒ the module is unconfigured ⇒ DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED.
  // This is the fail-closed line: it used to return true, which made every
  // unconfigured tenant's records public to every colleague.
  if (!context.owd) return levelGrants(DEFAULT_ACCESS_LEVEL_WHEN_UNCONFIGURED, mode);
  return levelGrants(context.owd.accessLevel, mode);
}

/**
 * Can `jwt` access `record` in `module` at `mode`?
 *
 * Loads the context for this one record. FAIL-CLOSED: a failed load throws
 * {@link SharingCheckUnavailableError} and the request fails.
 */
export async function canAccessRecord(
  prisma: CrmPrisma,
  tenantId: string,
  jwt: JwtPayload,
  module: SharingModule,
  record: AccessibleRecord,
  mode: AccessMode,
  subordinateIds?: ReadonlySet<string>
): Promise<boolean> {
  const context = await loadSharingContext(prisma, tenantId, module, record.id ? [record.id] : []);
  return decideAccess(context, jwt, record, mode, subordinateIds);
}

/**
 * Filter a list of records down to those the caller may READ, loading the
 * context once for the whole page. FAIL-CLOSED: a failed load throws, so a list
 * that cannot be evaluated is an error rather than an unfiltered page.
 */
export async function filterReadableRecords<T extends AccessibleRecord>(
  prisma: CrmPrisma,
  tenantId: string,
  jwt: JwtPayload,
  module: SharingModule,
  records: readonly T[],
  subordinateIds?: ReadonlySet<string>
): Promise<T[]> {
  if (records.length === 0) return [];
  const ids = records.map((record) => record.id).filter((id): id is string => typeof id === 'string');
  const context = await loadSharingContext(prisma, tenantId, module, ids);
  return records.filter((record) => decideAccess(context, jwt, record, 'read', subordinateIds));
}

/**
 * Is record-level sharing CONFIGURED for this (tenant, module)? True when at
 * least one OrgWideDefault OR one SharingRule row exists.
 *
 * REPORTING ONLY. Never gate an access check on this: an unconfigured module is
 * PRIVATE, so skipping the check when this is false is exactly the bypass this
 * module no longer has. Kept because the settings screen shows it.
 *
 * FAIL-CLOSED: on any error this THROWS rather than returning false.
 */
export async function isSharingConfigured(
  prisma: CrmPrisma,
  tenantId: string,
  module: SharingModule
): Promise<boolean> {
  try {
    const [owd, rule] = await Promise.all([
      prisma.orgWideDefault.findFirst({ where: { tenantId, module }, select: { id: true } }),
      prisma.sharingRule.findFirst({ where: { tenantId, module }, select: { id: true } }),
    ]);
    return Boolean(owd || rule);
  } catch (err) {
    throw new SharingCheckUnavailableError(module, err);
  }
}

/**
 * Load the minimal owner/territory fields needed to evaluate access for a single
 * record, tenant-scoped. Returns null if the record does not exist.
 *
 * `territoryId` is selected for the modules whose model HAS one: lead, deal and
 * account. Contact and Activity have no territory column, so they select only
 * `id` and `ownerId`, and a TERRITORY-sourced sharing rule cannot match them
 * (sourceMatchesRecord requires a non-null territoryId, so the rule grants
 * nothing there rather than being silently ignored).
 */
export async function loadRecordForAccess(
  prisma: CrmPrisma,
  tenantId: string,
  module: SharingModule,
  recordId: string,
  state: 'active' | 'archived' = 'active'
): Promise<AccessibleRecord | null> {
  // The soft-delete client hides archived rows by default. Restoration must
  // still authorize against the owner and territory of the archived row.
  const where = { id: recordId, tenantId, ...(state === 'archived' && { deletedAt: { not: null } }) };
  switch (module) {
    case 'lead': {
      const r = await prisma.lead.findFirst({ where, select: { id: true, ownerId: true, territoryId: true } });
      return r ?? null;
    }
    case 'deal': {
      const r = await prisma.deal.findFirst({ where, select: { id: true, ownerId: true, territoryId: true } });
      return r ?? null;
    }
    case 'account': {
      const r = await prisma.account.findFirst({ where, select: { id: true, ownerId: true, territoryId: true } });
      return r ?? null;
    }
    case 'contact': {
      // Contact has no territoryId column (prisma/schema.prisma, model Contact):
      // selecting one fails Prisma validation and turns every contact read
      // through this guard into a 500.
      const r = await prisma.contact.findFirst({ where, select: { id: true, ownerId: true } });
      return r ?? null;
    }
    case 'activity': {
      const r = await prisma.activity.findFirst({ where, select: { id: true, ownerId: true, entityType: true } });
      return r ?? null;
    }
    default:
      return null;
  }
}
