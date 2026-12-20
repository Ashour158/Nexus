import { registerObjectReads } from './routes/public-objects.routes.js';
import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase, requestTenantScopeHook } from '@nexus/service-utils';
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
// Request path: tenant-scoped. The schedule runner takes this one too - it asks
// nexus_active_tenants() which tenants have work and then runs each tenant's due rows
// inside that tenant's scope, so the plain client is only ever the client underneath it.
const scopedPrisma = getScopedPrisma();
const reports = createReportsService(scopedPrisma);

app.setErrorHandler(globalErrorHandler);

/**
 * Seed the request's tenant so the tenant-scoped client can bind it. One shared hook, so the
 * binding is the same in every service and proved once by a route-level test in service-utils:
 * the JWT's tenant for a user request, requestContext for an internal x-service-token route.
 * Without it the client refuses the query, and under the launch posture the policies would hide
 * every row: a list answers 200 with an empty array and a read by id answers 404 for a row that exists.
 */
app.addHook('preHandler', requestTenantScopeHook());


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

registerObjectReads(app, scopedPrisma);
await registerGraphQL(app, scopedPrisma);

await startService(app, port, async (a) => {
  await registerReportsRoutes(a, reports, scopedPrisma);
  await registerSavedReportsRoutes(a, scopedPrisma);
  await registerDashboardsRoutes(a, scopedPrisma);
  await registerFunnelRoutes(a, scopedPrisma);
  await registerBiRoutes(a, scopedPrisma);
  await registerAnnotationRoutes(a, scopedPrisma);
  await registerExportRoutes(a, reports, scopedPrisma);
  await registerSalesReportsRoutes(a, scopedPrisma);

  // Start background jobs (non-blocking)
  try {
    startSnapshotScheduler(scopedPrisma);
  } catch (err) {
    a.log.warn({ err }, 'Snapshot scheduler failed to start');
  }
  try {
    // Single consolidated schedule runner: renders + delivers BOTH the
    // self-serve ReportSchedule and the legacy DefinitionReportSchedule models
    // through the comm outbox email path (RR-H20 — previously the definition
    // schedules never executed).
    startScheduleRunner(scopedPrisma);
    // The failure below is loud; without this line a runner that started and a
    // runner that never fired look the same in a log, which is the shape of the
    // dead path this replaced (RR-H20).
    a.log.info('Report schedule runner started (tenant walk via nexus_active_tenants)');
  } catch (err) {
    a.log.warn({ err }, 'Schedule runner failed to start');
  }
});
