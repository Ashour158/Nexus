import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { getPrisma } from './prisma.js';
import { createReportingSweeper } from './lib/tenant-sweep.js';
import { enterTenantScope } from '@nexus/service-utils';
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
// The three scheduled-report sweeps ask "which schedules are due", which no tenant
// can answer, so they read their candidates as nexus_sweeper and run each report
// inside its own tenant. Without it the application role reads nothing under RLS
// and every subscription silently stops arriving.
const sweep = await createReportingSweeper(app.log as any).catch((err) => {
  app.log.error(
    { err },
    'reporting-service: cross-tenant sweeper unavailable (SWEEPER_DATABASE_URL or its grants); scheduled reports will NOT run'
  );
  return null;
});
const reports = createReportsService(prisma, sweep ?? prisma);

// Bind the request's tenant for the RLS session, after the JWT hook has run.
app.addHook('preHandler', async (request) => {
  const ctx = (request as any).requestContext;
  const tenantId = ctx?.get?.('tenantId') ?? (request as any).user?.tenantId;
  const userId = (request as any).user?.sub;
  if (typeof tenantId === 'string' && tenantId) {
    enterTenantScope({ tenantId, userId });
  }
});

app.setErrorHandler(globalErrorHandler);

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

await registerGraphQL(app, prisma);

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
    startSnapshotScheduler(prisma, sweep as any);
  } catch (err) {
    a.log.warn({ err }, 'Snapshot scheduler failed to start');
  }
  try {
    // Single consolidated schedule runner: renders + delivers BOTH the
    // self-serve ReportSchedule and the legacy DefinitionReportSchedule models
    // through the comm outbox email path (RR-H20 — previously the definition
    // schedules never executed).
    startScheduleRunner(prisma, sweep as any);
  } catch (err) {
    a.log.warn({ err }, 'Schedule runner failed to start');
  }
});
