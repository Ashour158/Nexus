import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase, enterTenantScope } from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { getPrisma, getScopedPrisma } from './prisma.js';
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
const scopedPrisma = getScopedPrisma();
const producer = new NexusProducer('data-service');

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


registerHealthRoutes(app, 'data-service', [() => checkDatabase(prisma)]);

await producer.connect().catch(() => undefined);
app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch { /* ignore */ }
});

await registerGraphQL(app, scopedPrisma);

const retentionJob = startRetentionJob(prisma);
const dataJobPoller = startDataJobPoller(prisma, producer);
// Hooks must be registered before startService() calls app.listen() — Fastify
// throws FST_ERR_INSTANCE_ALREADY_LISTENING on addHook after the server starts.
app.addHook('onClose', async () => {
  retentionJob.stop();
  dataJobPoller.stop();
});

await startService(app, port, async () => {
  await registerImportRoutes(app, scopedPrisma, producer);
  await registerExportRoutes(app, scopedPrisma);
  await registerRecycleRoutes(app, scopedPrisma);
  await registerInternalDataRoutes(app, scopedPrisma);
  await registerAuditRoutes(app, scopedPrisma);
  await registerViewsRoutes(app, scopedPrisma);
  await registerMappingTemplateRoutes(app, scopedPrisma);
  await registerDataJobRoutes(app, scopedPrisma, producer);
});
