import type { JwtPayload } from '@nexus/shared-types';
import { requireVerifiedTenant, verifyBearerToken } from '@nexus/service-utils';
export interface GraphQLContext {
  prisma: any;
  tenantId: string | null;
  userId: string | null;
  quoteViewer?: Pick<JwtPayload, 'permissions' | 'roles'>;
}

export function buildContext(prisma: any) {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    // The tenant comes from the header the route handler set after verifying the JWT.
    // The caller's own x-tenant-id is ignored: it let the caller choose whose rows to read.
    const tenantId: string = requireVerifiedTenant(request);
    const authHeader = request.headers.get('authorization');
    const token = await verifyBearerToken(authHeader);
    const viewer = token?.tenantId === tenantId ? token : null;
    return {
      prisma, tenantId, userId: viewer?.sub ?? null,
      quoteViewer: { permissions: viewer?.permissions ?? [], roles: viewer?.roles ?? [] },
    };
  };
}
