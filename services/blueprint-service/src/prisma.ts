import { PrismaClient } from '../../../node_modules/.prisma/blueprint-client/index.js';
import { createTenantScopedClient } from '@nexus/service-utils';
/**
 * The tenant binding. Every query runs inside a transaction that has already set
 * `app.current_tenant_id`, which is the setting the policies read, and a query
 * with no tenant in scope refuses rather than running unscoped.
 *
 * `skipModels` is empty and stays empty: a model that needs to be read across
 * tenants belongs to a sweep, and a sweep uses the cross-tenant client rather
 * than an exemption here.
 */
export function createBlueprintPrisma(base: PrismaClient) {
  return createTenantScopedClient(base, { onMissingTenant: 'throw' });
}

export type BlueprintPrisma = ReturnType<typeof createBlueprintPrisma>;

