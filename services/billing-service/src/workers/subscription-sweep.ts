import { activeTenants } from '@nexus/service-utils';
import { createBillingRawClient } from '../prisma.js';

/**
 * The tenants the subscription poller has work for.
 *
 * The poller has to find which tenants have subscriptions due for renewal, trial
 * conversion or dunning, and a tenant-scoped query cannot ask that question
 * because a worker has no tenant bound. It asks `nexus_active_tenants('Subscription')`
 * instead: a SECURITY DEFINER function that returns tenant ids and nothing else,
 * on the application role. Every read and write that follows runs inside that
 * tenant's scope through the tenant-scoped client.
 *
 * This file used to build a sweeper-role client with createCrossTenantClient and
 * read `SELECT DISTINCT "tenantId"` through it. The function answers the same
 * question with a narrower reach (ids only, one table, no raw SQL from here), so
 * the client is deleted rather than kept alongside it.
 */
export async function createTenantSweep(_log: {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}): Promise<() => Promise<string[]>> {
  return async () => activeTenants(createBillingRawClient(), 'Subscription');
}
