export interface GraphQLContext {
  tenantId: string | null;
  userId: string | null;
}

export function buildContext() {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    // The tenant comes from the header the server set after verifying the JWT. The
    // caller's own x-tenant-id and the tenant claim inside an unverified token are
    // both ignored: either one let the caller choose whose rows to read.
    const tenantId: string | null = requireVerifiedTenant(request);
    let userId: string | null = null;
    const authHeader = request.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      try {
        const payload = JSON.parse(Buffer.from(authHeader.split('.')[1], 'base64').toString());
        userId = payload.sub ?? null;
      } catch { /* ignore */ }
    }
    return { tenantId, userId };
  };
}

/** The header the server sets from the authenticated session, never the caller. */
export const VERIFIED_TENANT_HEADER = 'x-nexus-verified-tenant';

/**
 * The tenant the server verified for this request, or a refusal.
 *
 * This context used to take the tenant from the caller's `x-tenant-id` header,
 * and the resolvers filter on it (`where.tenantId` when present, no filter at all
 * when absent). In this service there is no tenant extension and no tenant-scoped
 * client behind that filter, so the header was the only thing deciding whose rows
 * a query returned: any authenticated caller could ask for another tenant's data
 * by sending a header it chose.
 *
 * The value now comes from `VERIFIED_TENANT_HEADER`, which the GraphQL route
 * handler sets from the request context the auth hook filled after verifying the
 * JWT, overwriting anything the caller sent. A request with no verified tenant is
 * refused rather than filtered with nothing.
 */
export function requireVerifiedTenant(request: Request): string {
  const tenantId = request.headers.get(VERIFIED_TENANT_HEADER);
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new Error(
      'GraphQL refused: no verified tenant on the request. The tenant is set by the ' +
        'server from the authenticated session, never by the caller.'
    );
  }
  return tenantId;
}
