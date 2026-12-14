import { verifyBearerToken } from '@nexus/service-utils';

export interface GraphQLContext {
  prisma: any;
  tenantId: string | null;
  userId: string | null;
}

/**
 * Trust ONLY the verified JWT.
 *
 * This used to take `tenantId` from the `x-tenant-id` header and `userId` from the unverified body
 * of the bearer token. Two consequences, and the second is the one that is easy to miss: any caller
 * could choose the tenant every resolver filtered on, and a request that carried a valid token but
 * no header had no tenant at all, because this context never read the token's tenant. Adding a
 * token path is therefore part of the fix, not a reordering of the header.
 *
 * Signature, `exp` and `nbf` are checked with the same precedence as the REST bootstrap (RS256 via
 * AUTH_JWKS_URL, else HS256 via JWT_SECRET). An absent or unverifiable token yields a null context
 * rather than a spoofable one.
 *
 * WHAT A NULL TENANT STILL DOES NOT PROTECT. Approval resolvers filter on `ctx.tenantId` directly.
 * A null tenant makes those filters match nothing, which fails closed, but the guard here is the
 * filter and not this context: anything that later adds a resolver reading a bare id must scope it
 * the way the territory rule resolvers do.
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
