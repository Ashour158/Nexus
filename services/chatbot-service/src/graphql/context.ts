import DataLoader from 'dataloader';
import type { ChatbotPrisma } from '../prisma.js';
import { requireVerifiedTenant } from '@nexus/service-utils';

export interface GraphQLContext {
  prisma: ChatbotPrisma;
  tenantId: string | null;
  userId: string | null;
  loaders: {
    conversationLoader: DataLoader<string, any>;
    messageLoader: DataLoader<string, any>;
  };
}

function createLoaders(prisma: ChatbotPrisma) {
  const conversationLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.conversation.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const messageLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.conversationMessage.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  return { conversationLoader, messageLoader };
}

export function buildContext(prisma: ChatbotPrisma) {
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
