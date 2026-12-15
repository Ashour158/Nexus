import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase, enterTenantScope } from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { getPrisma, getScopedPrisma } from './prisma.js';
import { createReportsService } from './services/reports.service.js';
import { registerReportsRoutes } from './routes/reports.routes.js';
import { registerSavedReportsRoutes } from './routes/saved-reports.routes.js';
import { registerDashboardsRoutes } from './routes/dashboards.routes.js';
import { registerFunnelRoutes } from './routes/funnel.routes.js';
import { registerBiRoutes } from './routes/bi.routes.js';
import { registerAnnotationRoutes } from './routes/annotations.routes.js';
import { registerExportRoutes } from './routes/export.routes.js';
import { registerSalesReportsRoutes } from './routes/sales-reports.routes.js';
import { startSnapshotScheduler } from './lib/snapshot.job.js';
import { startScheduleRunner } from './lib/schedule-runner.js';
import { registerGraphQL } from './graphql/index.js';

startTracing({ serviceName: 'reporting-service' });
const port = parseInt(process.env.PORT ?? '3021', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'reporting-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
// Request path: tenant-scoped. The snapshot scheduler and the schedule runner stay on the plain
// client, because they enumerate tenants before any one of them can be bound.
const scopedPrisma = getScopedPrisma();
const reports = createReportsService(scopedPrisma);

app.setErrorHandler(globalErrorHandler);

/**
 * Seed the request's tenant so the tenant-scoped client can bind it.
 *
 * `enterTenantScope` puts the tenant in the AsyncLocalStorage the scoped client reads, and the
 * client then runs every query in a transaction that has already executed
 * `set_config('app.current_tenant_id', <tenant>, true)`. Without this hook the client has nothing
 * to bind and refuses the query, and under the launch posture (non-owner role, policies installed)
 * the database would hide every row: a list answers 200 with an empty array and a read by id
 * answers 404 for a record that exists.
 *
 * The tenant comes from the verified JWT claim. For an internal service-to-service route the JWT
 * preHandler has already stepped aside for `x-service-token`, and `createService` seeds
 * `requestContext` from the caller's `x-tenant-id` instead, so that is the second source here.
 */
app.addHook('preHandler', async (request) => {
  const user = (request as any).user as { tenantId?: string; sub?: string } | undefined;
  const tenantId = user?.tenantId ?? ((request as any).requestContext?.get('tenantId') as string | undefined);
  if (tenantId) enterTenantScope({ tenantId, userId: user?.sub });
});


await app.register(rateLimit, {
  global: true,
  max: 300,
  timeWindow: '1 minute',
  errorResponseBuilder: (_req: any, context: any) => ({
    success: false,
    error: 'RATE_LIMIT_EXCEEDED',
    message: `Too many requests. Retry after ${context.after}.`,
  }),
});

registerHealthRoutes(app, 'reporting-service', [() => checkDatabase(prisma)]);

app.addHook('onClose', async () => {
  await prisma.$disconnect();
});

await registerGraphQL(app, scopedPrisma);

await startService(app, port, async (a) => {
  await registerReportsRoutes(a, reports, prisma);
  await registerSavedReportsRoutes(a, prisma);
  await registerDashboardsRoutes(a, prisma);
  await registerFunnelRoutes(a, prisma);
  await registerBiRoutes(a, prisma);
  await registerAnnotationRoutes(a, prisma);
  await registerExportRoutes(a, reports, prisma);
  await registerSalesReportsRoutes(a, prisma);

  // Start background jobs (non-blocking)
  try {
    startSnapshotScheduler(prisma);
  } catch (err) {
    a.log.warn({ err }, 'Snapshot scheduler failed to start');
  }
  try {
    // Single consolidated schedule runner: renders + delivers BOTH the
    // self-serve ReportSchedule and the legacy DefinitionReportSchedule models
    // through the comm outbox email path (RR-H20 — previously the definition
    // schedules never executed).
    startScheduleRunner(prisma);
  } catch (err) {
    a.log.warn({ err }, 'Schedule runner failed to start');
  }
});
