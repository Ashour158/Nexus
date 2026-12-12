export interface GraphQLContext {
  prisma: any;
  tenantId: string | null;
  userId: string | null;
}

export function buildContext(prisma: any) {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    // The tenant the server verified, not the one the caller wrote: the child-model
    // filters below depend on this value, so it must not be caller-controlled.
    const tenantId = requireVerifiedTenant(request);
    const authHeader = request.headers.get('authorization');
    let userId: string | null = null;
    if (authHeader?.startsWith('Bearer ')) {
      try {
        const token = authHeader.slice(7);
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf-8'));
        userId = payload.sub ?? null;
      } catch {
        // ignore invalid token
      }
    }
    return { prisma, tenantId, userId };
  };
}

/** The header the server sets from the authenticated session, never the caller. */
export const VERIFIED_TENANT_HEADER = 'x-nexus-verified-tenant';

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
