import { PrismaClient } from '../../../../node_modules/.prisma/workflow-client/index.js';
import { createCrossTenantClient, runInTenantScope } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';

/**
 * The client the six scheduled sweeps read their candidate rows through.
 *
 * "Which automation rules are due", "which executions are paused and due to
 * resume", "which SLA definitions are breached", "which journey enrollments are
 * due" - none of those questions has a tenant in it. A poller has no tenant bound,
 * so the scoped client refuses, and read as the application role every one of those
 * scans matches nothing and returns 0 rows without raising: the poller reports
 * success having done no work, which is what all six of this service's timers did
 * before this.
 *
 * The grant is SELECT on the candidate tables and nothing else. Every claim - the
 * reminder stamp, the nextRunAt advance, the breach row - happens inside the row's
 * own tenant on the scoped client, where a crossed write is a policy violation
 * rather than a silent success.
 */
const SWEPT_TABLES = [
  'AutomationRule',
  'WorkflowTemplate',
  'WorkflowExecution',
  'CommandJourneyEnrollment',
  'ScheduledAutomationAction',
  'SlaDefinition',
  'EscalationRule',
  'EscalationInstance',
] as const;

export async function createWorkflowSweeper(log: {
  info: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}): Promise<WorkflowPrisma> {
  const sweeper = await createCrossTenantClient(
    (url: string) => new PrismaClient({ datasources: { db: { url } } }),
    {
      purpose: 'the six scheduled sweeps find their candidate rows across every tenant',
      tables: SWEPT_TABLES.map((table) => ({ table, privileges: ['SELECT' as const] })),
      log,
    }
  );
  return sweeper as unknown as WorkflowPrisma;
}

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
