import DataLoader from 'dataloader';
import type { BlueprintPrisma } from '../prisma.js';
import { requireVerifiedTenant } from '@nexus/service-utils';

export interface GraphQLContext {
  prisma: BlueprintPrisma;
  tenantId: string | null;
  userId: string | null;
  loaders: {
    playbookLoader: DataLoader<string, any>;
    stageLoader: DataLoader<string, any>;
    templateLoader: DataLoader<string, any>;
    ruleLoader: DataLoader<string, any>;
  };
}

function createLoaders(prisma: BlueprintPrisma) {
  const playbookLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.playbook.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const stageLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.playbookStage.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const templateLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.dealTemplate.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  const ruleLoader = new DataLoader<string, any>(async (ids) => {
    const items = await prisma.stageTransitionRule.findMany({ where: { id: { in: [...ids] } } });
    const map = new Map(items.map((i: any) => [i.id, i]));
    return ids.map((id) => map.get(id) ?? null);
  });
  return { playbookLoader, stageLoader, templateLoader, ruleLoader };
}

export function buildContext(prisma: BlueprintPrisma) {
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
