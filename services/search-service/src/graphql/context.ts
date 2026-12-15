import { requireVerifiedTenant } from '@nexus/service-utils';
export interface GraphQLContext {
  tenantId: string | null;
  userId: string | null;
}

export function buildContext() {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    // The tenant comes from the header the route handler set after verifying the JWT,
    // never from the caller's x-tenant-id and never from the claim inside an unverified
    // token: either one let the caller choose whose rows to read.
    const tenantId: string = requireVerifiedTenant(request);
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
