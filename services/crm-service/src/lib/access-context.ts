import type { CrmPrisma } from '../prisma.js';
import type { JwtPayload } from '@nexus/shared-types';
import { resolveRecordScope, applyOwnershipScope } from '@nexus/service-utils';
import { resolveTeamMemberIds } from './team-resolver.js';

/**
 * Read-side access context assembled per request for the core sales objects.
 *
 * `ownershipWhere` is a Prisma-compatible `where` fragment produced by
 * {@link applyOwnershipScope} from the caller's resolved {@link RecordScope}:
 *   - scope 'all'  → {}                          (no ownership restriction)
 *   - scope 'own'  → { ownerId: <caller> }
 *   - scope 'team' → { ownerId: { in: [...] } }  (caller + direct reports)
 *   - scope null   → { ownerId: '__none__' }     (no access ⇒ matches nothing)
 *
 * This fragment is intersected INTO (never replaces) each list query's existing
 * tenantId + filter constraints, so tenant RLS and explicit `ownerId` filters
 * are preserved.
 */
export interface CrmReadAccessContext {
  ownershipWhere: Record<string, unknown>;
  roles: string[];
  /** Share a single request-local hierarchy between ownership and sharing checks. */
  teamIds?: ReadonlySet<string>;
}

/**
 * Compute the ownership-scope `where` fragment for `<resource>:read` and the
 * caller's roles (for field-level read masking).
 *
 * Team-scope membership is resolved from auth-service; if that resolution is
 * unavailable, deal reads and explicit visibility checks fail with a retryable 503.
 *
 * @param jwt       the authenticated caller
 * @param resource  the object being read: 'deal' | 'lead' | 'contact' | 'account'
 * @param token     the caller's Authorization header, forwarded for team resolution
 */
export async function buildReadAccessContext(
  jwt: JwtPayload,
  resource: 'deal' | 'lead' | 'contact' | 'account',
  token?: string,
  prisma?: CrmPrisma,
  options: { requireCompleteTeam?: boolean } = {}
): Promise<CrmReadAccessContext> {
  const permission = `${resource}s:read`;
  const scope = resolveRecordScope(jwt.permissions ?? [], permission);

  let teamMemberIds: string[] | undefined;
  if (scope === 'team') {
    teamMemberIds = await resolveTeamMemberIds(jwt.sub, token, jwt.tenantId, { requireComplete: resource === 'deal' || options.requireCompleteTeam === true });
  }

  const context = { roles: jwt.roles ?? [], ...(teamMemberIds && { teamIds: new Set(teamMemberIds) }) };
  const ownershipWhere = applyOwnershipScope(scope, {
    userId: jwt.sub,
    teamMemberIds,
  });

  if (prisma && scope && scope !== 'all') {
    const shared = await prisma.manualShare.findMany({
      where: {tenantId:jwt.tenantId,module:resource,accessLevel:{in:['READ','READ_WRITE','PUBLIC_READ','PUBLIC_READ_WRITE']},
        OR:[{granteeType:'USER',granteeId:jwt.sub},{granteeType:'ROLE',granteeId:{in:jwt.roles??[]}}]},
      select:{recordId:true},
    });
    if (shared.length) return {
      ownershipWhere:{AND:[{OR:[ownershipWhere,{id:{in:shared.map(row=>row.recordId)}}]}]},
      ...context,
    };
  }
  return { ownershipWhere, ...context };
}

/**
 * The caller plus their reporting sub-tree, for record-level sharing's
 * hierarchy branch. A resolver failure collapses to the caller alone (see
 * {@link resolveTeamMemberIds}), which narrows access rather than widening it.
 */
export async function resolveSubordinateIds(
  jwt: JwtPayload,
  token?: string
): Promise<ReadonlySet<string>> {
  return new Set(await resolveTeamMemberIds(jwt.sub, token, jwt.tenantId));
}
