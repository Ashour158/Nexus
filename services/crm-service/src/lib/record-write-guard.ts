import type { CrmPrisma } from '../prisma.js';
import type { JwtPayload } from '@nexus/shared-types';
import { resolveRecordScope } from '@nexus/service-utils';
import { lockBlockingWrite } from './record-lock.js';
import { canAccessRecord, loadRecordForAccess, type SharingModule } from './sharing.js';
import { resolveTeamMemberIds } from './team-resolver.js';
import { governanceFailClosed, GovernanceUnavailableError } from './governance-mode.js';

/**
 * Unified write-access guard for the accounts / contacts / deals PATCH paths.
 *
 * Ordering (per the data-governance brief): LOCK check → SHARING/write check.
 * The review intercept and the actual write run AFTER this in the route.
 *
 * FAIL-CLOSED:
 *  - Record locking is independent: an active lock the caller cannot bypass →
 *    blocked with status 423, regardless of sharing config.
 *  - Sharing is ALWAYS evaluated. A module with no OrgWideDefault is PRIVATE,
 *    so a caller who cannot WRITE the record is blocked with status 403. This
 *    used to be skipped when the module was unconfigured, which made every
 *    unconfigured tenant's records writable by every colleague.
 *  - A failed sharing check throws and the write fails; it never resolves to
 *    allow. The ownership-scope block below follows the governance posture on a
 *    resolution fault: with NEXUS_GOVERNANCE_FAIL_CLOSED on it refuses with the
 *    same 503 the other write guards produce, because "we could not resolve the
 *    scope" is not "the caller may write this"; with it off it allows the write
 *    and logs a warning naming the module, the record and the tenant, because a
 *    fault that silently allowed a cross-owner write used to leave no trace.
 *
 * Returns `{ ok: true }` to proceed, or a blocking result the route turns into
 * the given HTTP status.
 */
export type WriteGuardResult =
  | { ok: true }
  | { ok: false; status: 423; code: 'LOCKED'; message: string; lock: unknown }
  | { ok: false; status: 403; code: 'FORBIDDEN'; message: string };

/**
 * The read permission each sharing module's record scope is resolved from.
 *
 * Written out rather than built as `${module}s:read`. That interpolation is
 * right for account, contact, deal and lead and produces "activitys:read" for
 * activity, which no token holds: the scope then resolved to null, the ownership
 * branch was taken by every caller, and an admin could not edit a colleague's
 * activity. A missing entry here is a compile error (the record is exhaustive
 * over SharingModule), so a sixth module cannot arrive without one.
 */
const SCOPE_PERMISSION: Record<SharingModule, string> = {
  account: 'accounts:read',
  contact: 'contacts:read',
  deal: 'deals:read',
  lead: 'leads:read',
  activity: 'activities:read',
};

export async function guardRecordWrite(
  prisma: CrmPrisma,
  jwt: JwtPayload,
  module: SharingModule,
  recordId: string,
  token?: string,
  state: 'active' | 'archived' = 'active'
): Promise<WriteGuardResult> {
  // 1. Record lock.
  const lock = await lockBlockingWrite(prisma, jwt.tenantId, module, recordId, jwt);
  if (lock) {
    return { ok: false, status: 423, code: 'LOCKED', message: `Record is locked${lock.reason ? `: ${lock.reason}` : ''}`, lock };
  }

  // 2. Sharing (fail-closed): always evaluated.
  const record = await loadRecordForAccess(prisma, jwt.tenantId, module, recordId, state);
  // Record missing → let the downstream write path produce its own 404.
  if (record) {
    // Hierarchy access needs the caller's reporting sub-tree. Resolved only when
    // the record belongs to someone else, and the resolver fails closed to the
    // caller's own id, so an unavailable auth-service narrows rather than widens.
    const subordinateIds =
      record.ownerId && record.ownerId !== jwt.sub
        ? new Set(await resolveTeamMemberIds(jwt.sub, token, jwt.tenantId))
        : undefined;
    const allowed = await canAccessRecord(prisma, jwt.tenantId, jwt, module, record, 'write', subordinateIds);
    if (!allowed) {
      return { ok: false, status: 403, code: 'FORBIDDEN', message: 'You do not have write access to this record' };
    }
  }

  // 3. Ownership scope (own / team / all). Mirrors the READ scope — you cannot
  //    edit or delete what you cannot see. A plain grant / `:all` imposes nothing
  //    (admins and full-access roles are unaffected); `:own` requires the caller
  //    own the record; `:team` allows the caller's reporting sub-tree. Fail-open
  //    on any resolution error so a legitimate write is never blocked by a fault.
  try {
    const scopePermission = SCOPE_PERMISSION[module];
    if (!scopePermission) {
      // Not a policy decision: there is no entry for this module, so the scope
      // cannot be resolved and guessing one is how a permission check becomes
      // decorative. The message says which module, because the fix is the map.
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: `No record scope is defined for module '${module}', so this write was refused rather than guessed.`,
      };
    }
    const scope = resolveRecordScope(jwt.permissions ?? [], scopePermission);
    if (scope === null) {
      // Null is "the caller's scope could not be resolved", which is neither
      // 'all' nor 'own'. Reading it as 'all' is the fail-open shape this module
      // exists to remove; reading it as 'own' silently locks people out, which is
      // what a misspelled permission name did. It refuses, and it names the
      // permission it looked for so the next reader can tell a missing grant or a
      // missing map entry from a policy decision.
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message:
          `Your record scope could not be resolved: no grant for '${scopePermission}' was found ` +
          `(module '${module}'). The write was refused. If you believe you have access, this is a ` +
          'missing permission or a missing scope entry, not a policy.',
      };
    }
    if (scope !== 'all') {
      const rec = await (prisma as unknown as Record<string, { findFirst: (a: unknown) => Promise<{ ownerId: string | null } | null> }>)[
        module
      ].findFirst({ where: { id: recordId, tenantId: jwt.tenantId, ...(state === 'archived' && { deletedAt: { not: null } }) }, select: { ownerId: true } });
      // Missing record → let the write path 404; only enforce on records that exist.
      if (rec) {
        let inScope = rec.ownerId === jwt.sub;
        if (!inScope && scope === 'team') {
          const teamIds = await resolveTeamMemberIds(jwt.sub, token, jwt.tenantId);
          inScope = rec.ownerId != null && teamIds.includes(rec.ownerId);
        }
        if (!inScope) {
          return { ok: false, status: 403, code: 'FORBIDDEN', message: 'This record is outside your ownership scope' };
        }
      }
    }
  } catch (err) {
    // The scope could not be resolved: a database fault on the ownership lookup,
    // a token fault in team resolution, or anything else thrown inside the block.
    // That is not a decision that the caller may write this record.
    if (governanceFailClosed()) {
      throw new GovernanceUnavailableError('record-write-scope');
    }
    // Fail-open only while the posture switch is off, and never silently: this
    // path allows a write the scope check did not authorise, so it says which
    // module, record and tenant it did that for.
    console.warn(
      '[record-write-guard] record scope could not be resolved; the write was ALLOWED because ' +
        'NEXUS_GOVERNANCE_FAIL_CLOSED is off. Set it to refuse instead.',
      { module, recordId, tenantId: jwt.tenantId, error: err instanceof Error ? err.message : String(err) }
    );
  }

  return { ok: true };
}

/** A record skipped by a bulk/mass operation because the write guard blocked it. */
export type SkippedRecord = {
  id: string;
  status: 423 | 403;
  code: 'LOCKED' | 'FORBIDDEN';
  message: string;
};

/**
 * Partition a set of record ids into those the caller may write and those the
 * write guard blocks (locked → 423, sharing-restricted → 403). Used by the
 * mass-/bulk-mutation paths so a locked or sharing-restricted record is never
 * silently mutated: blocked records are skipped and reported, the rest proceed.
 *
 * Same fail-closed semantics as {@link guardRecordWrite}: an unconfigured module
 * is PRIVATE, so ids the caller cannot write are reported in `skipped`.
 */
export async function partitionWritableRecords(
  prisma: CrmPrisma,
  jwt: JwtPayload,
  module: SharingModule,
  ids: string[],
  token?: string
): Promise<{ allowed: string[]; skipped: SkippedRecord[] }> {
  const allowed: string[] = [];
  const skipped: SkippedRecord[] = [];
  for (const id of ids) {
    const guard = await guardRecordWrite(prisma, jwt, module, id, token);
    if (guard.ok) {
      allowed.push(id);
    } else {
      skipped.push({ id, status: guard.status, code: guard.code, message: guard.message });
    }
  }
  return { allowed, skipped };
}
