import type { PrismaClient } from '../../../../node_modules/.prisma/document-client/index.js';
import DataLoader from 'dataloader';

export interface GraphQLContext {
  prisma: PrismaClient;
  tenantId: string | null;
  userId: string | null;
  loaders: {
    documentLoader: DataLoader<string, any>;
    folderLoader: DataLoader<string, any>;
    versionLoader: DataLoader<string, any>;
    permissionLoader: DataLoader<string, any>;
  };
}

function createLoaders(prisma: PrismaClient) {
  const documentLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.document.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const folderLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.folder.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const versionLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.documentVersion.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const permissionLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.documentPermission.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  return { documentLoader, folderLoader, versionLoader, permissionLoader };
}

export function buildContext(prisma: PrismaClient) {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    // The tenant the server verified, not the one the caller wrote: the resolvers
    // filter on this value, and this service no longer has an extension to override it.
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
