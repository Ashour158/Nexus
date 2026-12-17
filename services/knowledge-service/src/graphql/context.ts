import DataLoader from 'dataloader';
import type { KnowledgePrisma } from '../prisma.js';

export interface GraphQLContext {
  prisma: KnowledgePrisma;
  tenantId: string | null;
  userId: string | null;
  editorial?: boolean;
  loaders: {
    categoryLoader: DataLoader<string, any>;
    articleLoader: DataLoader<string, any>;
  };
}

function createLoaders(prisma: KnowledgePrisma, tenantId: string, editorial: boolean) {
  const categoryLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.kbCategory.findMany({ where: { tenantId, id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const articleLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.kbArticle.findMany({ where: { tenantId, status: editorial ? undefined : 'PUBLISHED', id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  return { categoryLoader, articleLoader };
}

export function buildContext(prisma: KnowledgePrisma) {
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
    const editorial = request.headers.get('x-nexus-verified-kb-editor') === '1';
    return { prisma, tenantId, userId, editorial, loaders: createLoaders(prisma, tenantId, editorial) };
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
 * a query returned.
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

/**
 * The tenant a write may stamp, or a refusal.
 *
 * `ctx.tenantId ?? 'default'` created rows inside a tenant nobody chose, and the
 * request path cannot tell such a row from a real tenant's afterwards. The Prisma
 * tenant extension currently overwrites the column before it reaches the database,
 * which is why the placeholder was invisible; it stops being invisible the moment
 * the client is swapped for the tenant-scoped one, which injects nothing into
 * `data`.
 *
 * `site` is for the error message only: the mutation that refused.
 */
export function requireTenantId(tenantId: string | null | undefined, site: string): string {
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new Error(
      `${site} refused: no verified tenant in the request context. ` +
        'A write is not allowed to choose a placeholder tenant.'
    );
  }
  return tenantId;
}
