import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { getPrisma } from './prisma.js';
import { createDataSweeper } from './lib/tenant-sweep.js';
import { enterTenantScope } from '@nexus/service-utils';
import { registerImportRoutes } from './routes/import.routes.js';
import { registerExportRoutes } from './routes/export.routes.js';
import { registerRecycleRoutes } from './routes/recycle.routes.js';
import { registerInternalDataRoutes } from './routes/internal.routes.js';
import { registerAuditRoutes } from './routes/audit.routes.js';
import { registerViewsRoutes } from './routes/views.routes.js';
import { registerMappingTemplateRoutes } from './routes/mapping-template.routes.js';
import { registerDataJobRoutes } from './routes/data-job.routes.js';
import { registerGraphQL } from './graphql/index.js';
import { startRetentionJob } from './jobs/retention.job.js';
import { startDataJobPoller } from './jobs/data-job.poller.js';

startTracing({ serviceName: 'data-service' });
const port = parseInt(process.env.PORT ?? '3015', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'data-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
// Both jobs ask a cross-tenant question ("which jobs are due", "which rows have
// expired"), so they read their candidates as nexus_sweeper. If the sweeper cannot
// be built the jobs do not start: a sweep that runs and reads nothing is worse
// than one that is visibly not running.
const sweep = await createDataSweeper(app.log as any).catch((err) => {
  app.log.error({ err }, 'data-service: cross-tenant sweeper unavailable (SWEEPER_DATABASE_URL or its grants); scheduled jobs and retention will NOT run');
  return null;
});
const producer = new NexusProducer('data-service');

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

registerHealthRoutes(app, 'data-service', [() => checkDatabase(prisma)]);

await producer.connect().catch(() => undefined);
app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch { /* ignore */ }
});

await registerGraphQL(app, prisma);

const retentionJob = sweep ? startRetentionJob(prisma, sweep) : null;
const dataJobPoller = sweep ? startDataJobPoller(prisma, sweep, producer) : null;
// Hooks must be registered before startService() calls app.listen() — Fastify
// throws FST_ERR_INSTANCE_ALREADY_LISTENING on addHook after the server starts.
app.addHook('onClose', async () => {
  retentionJob?.stop();
  dataJobPoller?.stop();
});

await startService(app, port, async () => {
  await registerImportRoutes(app, prisma, producer);
  await registerExportRoutes(app, prisma);
  await registerRecycleRoutes(app, prisma);
  await registerInternalDataRoutes(app, prisma);
  await registerAuditRoutes(app, prisma);
  await registerViewsRoutes(app, prisma);
  await registerMappingTemplateRoutes(app, prisma);
  await registerDataJobRoutes(app, prisma, producer);
});
