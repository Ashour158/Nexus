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
 * rather than a spoofable one; resolvers treat null as "no rows", never as "all rows".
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
