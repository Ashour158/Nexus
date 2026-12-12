import DataLoader from 'dataloader';
import type { IncentivePrisma } from '../prisma.js';

export interface GraphQLContext {
  prisma: IncentivePrisma;
  tenantId: string | null;
  userId: string | null;
  loaders: {
    contestLoader: DataLoader<string, any>;
    entryLoader: DataLoader<string, any>;
    badgeLoader: DataLoader<string, any>;
    awardLoader: DataLoader<string, any>;
  };
}

function createLoaders(prisma: IncentivePrisma) {
  const contestLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.contest.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const entryLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.contestEntry.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const badgeLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.badge.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const awardLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.badgeAward.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  return { contestLoader, entryLoader, badgeLoader, awardLoader };
}

export function buildContext(prisma: IncentivePrisma) {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    const tenantId: string | null = requireVerifiedTenant(request);
    let userId: string | null = null;
    const authHeader = request.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      try {
        const payload = JSON.parse(Buffer.from(authHeader.split('.')[1], 'base64').toString());
        // No tenant from the token: an unverified claim is not a verified tenant.
        userId = payload.sub ?? null;
      } catch { /* ignore */ }
    }
    return { prisma, tenantId, userId, loaders: createLoaders(prisma) };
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
