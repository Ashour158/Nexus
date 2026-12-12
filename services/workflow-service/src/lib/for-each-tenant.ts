import { runInTenantScope } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';

/**
 * Run a unit of work once per tenant, inside that tenant's scope.
 *
 * The tenant list is the one deliberate cross-tenant read in the path and it
 * returns ids only. A sweep that finds nothing for a tenant simply does no work for
 * it, which is the difference between an empty pass and a pass that never happened.
 */
export async function forEachTenant(
  sweep: WorkflowPrisma,
  work: (tenantId: string) => Promise<void>
): Promise<number> {
  const tenants = await sweep.$queryRaw<Array<{ tenant_id: string }>>`
    SELECT tenant_id FROM nexus_active_tenants() ORDER BY tenant_id
  `;
  let ran = 0;
  for (const row of tenants) {
    const tenantId = row.tenant_id;
    await runInTenantScope({ tenantId }, () => work(tenantId));
    ran += 1;
  }
  return ran;
}
