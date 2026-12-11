import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { NexusProducer } from '@nexus/kafka';
import { enterTenantScope } from '@nexus/service-utils';
import { createApprovalClient, getHealthPrisma, getPrisma } from './prisma.js';
import { registerPoliciesRoutes } from './routes/policies.routes.js';
import { registerRequestsRoutes } from './routes/requests.routes.js';
import { registerInternalApprovalRoutes } from './routes/internal.routes.js';
import { registerGraphQL } from './graphql/index.js';
import { startGdprConsumer } from './consumers/gdpr.consumer.js';
import { startEscalationWorker } from './services/escalation.worker.js';

startTracing({ serviceName: 'approval-service' });
const port = parseInt(process.env.PORT ?? '3014', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'approval-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
const producer = new NexusProducer('approval-service');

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
registerHealthRoutes(app, 'approval-service', [() => checkDatabase(getHealthPrisma())]);

/**
 * Bind the request's tenant for the tenant-bound client. `createService` has
 * already verified the JWT and put the claims on `request.user`, so this reads a
 * verified tenant and never a header. Registered before every route below: a
 * Fastify hook does not reach handlers registered before it.
 *
 * A request with no verified user binds no scope, and its queries now refuse
 * rather than running unscoped.
 */
app.addHook('preHandler', async (request) => {
  const user = (request as unknown as { user?: { tenantId?: string; sub?: string } }).user;
  if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
});
app.setErrorHandler(globalErrorHandler);

const gdprConsumer = await startGdprConsumer(prisma).catch((err) => {
  console.warn('GDPR consumer failed to start;', err);
  return null;
});

await producer.connect().catch(() => undefined);

// The escalation sweep reads across tenants, so it builds its own client from
// SWEEPER_DATABASE_URL inside the worker. A service that cannot build it still
// serves HTTP, but the failure is logged at error level with the reason: "nothing
// escalates" is not a warning-shaped fact.
let escalationWorker: { stop: () => void } | null = null;
try {
  escalationWorker = await startEscalationWorker(createApprovalClient, producer, app.log);
} catch (err) {
  app.log.error(
    { err },
    'Escalation worker NOT started: no cross-tenant access. Stale approvals will not be escalated until this is fixed.'
  );
}

app.addHook('onClose', async () => {
  try { escalationWorker?.stop(); } catch { /* ignore */ }
  try { await gdprConsumer?.disconnect(); } catch { /* ignore */ }
  try { await producer.disconnect(); } catch { /* ignore */ }
});

await registerGraphQL(app, prisma);

await startService(app, port, async () => {
  await registerPoliciesRoutes(app, prisma);
  await registerRequestsRoutes(app, prisma, producer);
  await registerInternalApprovalRoutes(app, prisma, producer);
});
