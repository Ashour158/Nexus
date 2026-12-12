import { PrismaClient } from '../../../../node_modules/.prisma/billing-client/index.js';
import { createCrossTenantClient } from '@nexus/service-utils';

/**
 * The tenants the subscription poller has work for.
 *
 * The poller is the one thing in this service that must see every tenant: it has to
 * find which tenants have subscriptions due for renewal, trial conversion or dunning,
 * and a tenant-scoped query cannot ask that question because a worker has no tenant
 * bound. It reads through nexus_sweeper, which holds SELECT on "Subscription" and
 * nothing else, and it reads one column: the tenant id. Every read and write that
 * follows runs inside that tenant's scope through the tenant-scoped client.
 *
 * tenant-binding: cross-tenant the subscription poller must find which tenants have work before it can scope any of them
 *
 * This file is the service's declared cross-tenant construction site. The sweep is a raw
 * SELECT because the client it runs on is the sweeper role's, not Prisma's.
 */
export async function createTenantSweep(log: {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}): Promise<() => Promise<string[]>> {
  const sweeper = await createCrossTenantClient(
    (url) => new PrismaClient({ datasources: { db: { url } } }),
    {
      purpose: 'subscription poller finds which tenants have renewals, trials or dunning due',
      tables: [{ table: 'Subscription', privileges: ['SELECT'] }],
      log,
    }
  );

  return async () => {
    const rows = await sweeper.$queryRawUnsafe<Array<{ tenantId: string }>>(
      `SELECT DISTINCT "tenantId" FROM "Subscription" WHERE "deletedAt" IS NULL ORDER BY "tenantId"`
    );
    return rows.map((r) => r.tenantId);
  };
}
