import {
  VERIFIED_TENANT_HEADER,
  VERIFIED_USER_HEADER,
  requireVerifiedTenant,
  requireVerifiedUser,
} from '@nexus/service-utils';

export {
  VERIFIED_TENANT_HEADER,
  VERIFIED_USER_HEADER,
  requireVerifiedTenant,
  requireVerifiedUser,
};

export interface GraphQLContext {
  prisma: any;
  tenantId: string | null;
  userId: string | null;
}

export function buildContext(prisma: any) {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    const tenantId: string = requireVerifiedTenant(request);
    const userId: string = requireVerifiedUser(request);
    return { prisma, tenantId, userId };
  };
}
