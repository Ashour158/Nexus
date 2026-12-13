import { verifyBearerToken } from '@nexus/service-utils';

export interface GraphQLContext {
  prisma: any;
  tenantId: string | null;
  userId: string | null;
}

/**
 * Trust ONLY the verified JWT.
 *
 * This used to read `tenantId` straight off an `x-tenant-id` header and base64-decode the JWT body
 * to get `userId`, with no signature check on either. Any caller could therefore choose the tenant
 * every resolver filtered on, and the tenant-scoped tables in this service (Territory,
 * LeadRoutingLog, RoundRobinState) would answer for whichever tenant the header named. A table with
 * a row-level policy is no protection when the policy is fed a spoofed tenant.
 *
 * Signature, `exp` and `nbf` are checked with the same precedence as the REST bootstrap (RS256 via
 * AUTH_JWKS_URL, else HS256 via JWT_SECRET). An absent or unverifiable token yields a null context
 * rather than a spoofable one.
 *
 * WHAT A NULL TENANT STILL DOES NOT PROTECT. The TerritoryRule resolvers in resolvers.ts treat a
 * null tenant as "no rows", and so does everything this PR scopes through `ruleTenantWhere`.
 * `tenantListWhere` and `tenantFirstWhere` in the same file still return `{}` and `{ id }` when the
 * tenant is null, which means every row of Territory, LeadRoutingLog and RoundRobinState; the
 * `territory`, `territories`, `leadRoutingLogs` and `roundRobinStates` resolvers therefore fail
 * OPEN on a null tenant, not closed. That is a known gap, deferred on purpose rather than
 * overlooked: fixing it means changing the predicate on every model in this service, which is not a
 * launch-week change. It is not reachable over HTTP today because `createService`'s preHandler
 * answers 401 for an unauthenticated request before this context is built and `/graphql` is not a
 * public route, so a null tenant needs a verified token that carries no tenant claim. Do not read
 * this comment as a promise about the whole service: it is a promise about the rule resolvers.
 */
export function buildContext(prisma: any) {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    const payload = await verifyBearerToken(request.headers.get('authorization'));
    return {
      prisma,
      tenantId: payload?.tenantId ?? null,
      userId: payload?.sub ?? null,
    };
  };
}
