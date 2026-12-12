/**
 * Proof: workflow-service's scheduled sweeps, tenant by tenant.
 *
 * Run from services/workflow-service (copy this file in, run it, delete it):
 *
 *   cp ../../scripts/proofs/workflow-sweeps.ts prove-sweeps.ts
 *   WORKFLOW_DATABASE_URL=postgresql://nexus_app@127.0.0.1:5432/nexus_workflow \
 *   SWEEPER_DATABASE_URL=postgresql://nexus_sweeper@127.0.0.1:5432/nexus_workflow \
 *     npx tsx prove-sweeps.ts
 *
 * The database must be built the production way: prisma migrate deploy, then
 * 20261210120200_app_role.sql, 20261210120000_tenant_isolation_rls.sql,
 * 20261212000000_sweeper_role.sql and 20261212260000_workflow_sweeper_grants.sql.
 *
 * What it shows: the shape the pollers used (one unscoped scan on the bare client)
 * returns 0 rows and raises nothing - the silent no-op; the sweeper sees both tenants'
 * due rows; and both pollers act on every tenant's row.
 *
 * What it does not cover: the five other pollers, which take the same shape and are
 * exercised by the same sweeper; Kafka delivery; or the workflow engine's own work.
 */
import { createWorkflowSweeper } from './src/lib/tenant-sweep.js';
import { startPausedExecutionPoller } from './src/services/paused-execution.poller.js';
import { startScheduleTrigger } from './src/services/schedule-trigger.js';
import { createTenantScopedClient } from '@nexus/service-utils';
import { PrismaClient } from '../../node_modules/.prisma/workflow-client/index.js';

const log = { info: () => {}, warn: () => {}, error: console.error } as any;
const bare = new PrismaClient({ datasources: { db: { url: process.env.WORKFLOW_DATABASE_URL } } }) as any;
const prisma = createTenantScopedClient(bare) as any;
const sweep = await createWorkflowSweeper(log);

// RED: the shape both pollers used - one unscoped scan on the bare client. RLS is on
// and no tenant is bound, so the policies match nothing: 0 rows, no error, and the
// poller reports success having examined nothing.
const oldPaused = await bare.workflowExecution.findMany({ where: { status: 'PAUSED', resumeAt: { lte: new Date() } } });
const oldTemplates = await bare.workflowTemplate.findMany({ where: { trigger: 'schedule', isActive: true } });
console.log('RED old-shape paused', oldPaused.length, 'templates', oldTemplates.length);

// GREEN: what the sweeper sees.
const sweptPaused = await sweep.workflowExecution.findMany({ where: { status: 'PAUSED', resumeAt: { lte: new Date() } }, select: { id: true, tenantId: true } });
const sweptTemplates = await sweep.workflowTemplate.findMany({ where: { trigger: 'schedule', isActive: true }, select: { id: true, tenantId: true } });
console.log('GREEN swept paused', JSON.stringify(sweptPaused), 'templates', JSON.stringify(sweptTemplates));

// Drive the two pollers once each.
const stopPaused = startPausedExecutionPoller(sweep, { runExecution: async (id: string) => { console.log('RESUME', id); } }, log, 200);
const scheduleHandle = startScheduleTrigger(prisma, sweep, { publish: async () => undefined } as any, log, 200);
await new Promise((r) => setTimeout(r, 1200));
stopPaused();
clearInterval(scheduleHandle as any);

const after = await sweep.workflowTemplate.findMany({ where: { trigger: 'schedule' }, select: { id: true, tenantId: true, nextRunAt: true } });
console.log('AFTER templates', JSON.stringify(after.map((t: any) => [t.id, t.tenantId, t.nextRunAt?.toISOString()])));
process.exit(0);
