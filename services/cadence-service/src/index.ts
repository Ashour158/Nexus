import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, enterTenantScope, startService, globalErrorHandler, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { NexusConsumer, NexusProducer, TOPICS } from '@nexus/kafka';
import { getPrisma, getPingClient } from './prisma.js';
import { tenantBound } from './consumers-tenant-bound.js';
import { createCadencesService } from './services/cadences.service.js';
import { createEnrollmentsService } from './services/enrollments.service.js';
import { startStepRunner } from './workers/step-runner.js';
import { createRepStepsService } from './services/rep-steps.service.js';
import { registerRepStepsRoutes } from './routes/rep-steps.routes.js';
import { registerCadencesRoutes } from './routes/cadences.routes.js';
import { registerEnrollmentsRoutes } from './routes/enrollments.routes.js';
import { registerInternalRoutes } from './routes/internal.routes.js';
import { registerGraphQL } from './graphql/index.js';

startTracing({ serviceName: 'cadence-service' });
const port = parseInt(process.env.PORT ?? '3018', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'cadence-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
const producer = new NexusProducer('cadence-service');
const consumer = new NexusConsumer('cadence-service-events');

const cadences = createCadencesService(prisma);
const enrollments = createEnrollmentsService(prisma, producer);
//
// The step runner is the service's only cross-tenant worker: it has to find the
// executions that are due before it can scope any of them, so it asks
// nexus_active_tenants('StepExecution') and then binds each tenant it names.
//
// It is optional here, exactly as blueprint's SLA poller and comm's pollers are: a
// service that cannot build its sweeper client still serves HTTP, and crashing
// instead took the whole container down seven times in the cold start gate. The
// failure is logged at error level with the consequence named, because "cadence
// steps are not advancing" is not a warning-shaped fact.
let stopStepRunner: (() => Promise<void> | void) | null = null;
try {
  const started = await startStepRunner(prisma, producer, app.log);
  stopStepRunner = started.stop;
  app.log.info('cadence step runner started (tenant walk via nexus_active_tenants)');
} catch (err) {
  app.log.error(
    { err },
    'cadence step runner NOT started: it could not enumerate the tenants with due executions. Due steps will not advance and enrollments will stall until this is fixed.'
  );
}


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
/**
 * Bind the request's tenant for the tenant-bound client.
 *
 * This replaces the service-local AsyncLocalStorage that only the removed Prisma
 * extension read. `requestContext.tenantId` is set from the verified JWT on an
 * ordinary route and from `x-tenant-id` under the service token on an internal one;
 * `request.user.tenantId` is the fallback. A request with neither binds nothing and
 * the client refuses rather than running unscoped.
 */
app.addHook('preHandler', async (request) => {
  const ctx = (request as any).requestContext;
  const fromContext = ctx?.get?.('tenantId');
  const user = (request as any).user;
  const tenantId = typeof fromContext === 'string' && fromContext ? fromContext : user?.tenantId;
  if (typeof tenantId === 'string' && tenantId) {
    enterTenantScope({ tenantId, userId: user?.sub ?? ctx?.get?.('userId') });
  }
});

registerHealthRoutes(app, 'cadence-service', [() => checkDatabase(getPingClient() as any)]);
app.setErrorHandler(globalErrorHandler);

await producer.connect().catch(() => undefined);
await consumer.subscribe([TOPICS.ACTIVITIES, TOPICS.EMAILS]).catch(() => undefined);
consumer.on('activity.completed', tenantBound('activity.completed', async (event) => {
  const payload = event.payload as { type?: string; contactId?: string };
  if (payload.type !== 'MEETING' || !payload.contactId) return;
  const rows = await prisma.cadenceEnrollment.findMany({
    where: { tenantId: event.tenantId, status: 'ACTIVE', objectId: payload.contactId },
  });
  await Promise.all(
    rows.map((r) => enrollments.exitEnrollment(event.tenantId, r.id, 'meeting_booked'))
  );
}));

// exitOnReply: when a prospect replies to an email, exit their active
// enrollments whose cadence template has exitOnReply=true. This mirrors the
// exitOnMeeting consumer above but gates on the template flag. comm-service /
// email-sync can drive this either by emitting a reply event on the EMAILS
// topic, or by calling the internal /internal/cadence/reply-signal endpoint.
// Both paths are fully guarded so a Kafka/DB hiccup can never crash the service.
const handleReplySignal = async (event: {
  tenantId: string;
  payload: unknown;
}): Promise<void> => {
  try {
    const payload = (event.payload ?? {}) as { contactId?: string; leadId?: string; objectId?: string };
    const objectId = payload.contactId ?? payload.leadId ?? payload.objectId;
    if (!event.tenantId || !objectId) return;
    await enrollments.exitEnrollmentsForObject(event.tenantId, objectId, 'exitOnReply', 'replied');
  } catch {
    /* never let a reply signal crash the consumer */
  }
};
consumer.on('email.replied', tenantBound('email.replied', handleReplySignal));
consumer.on('email.received', tenantBound('email.received', handleReplySignal));
await consumer.start().catch(() => undefined);

app.addHook('onClose', async () => {
  try { await stopStepRunner?.(); } catch { /* ignore */ }
  try { await producer.disconnect(); } catch { /* ignore */ }
  try { await consumer.disconnect(); } catch { /* ignore */ }
});

await registerGraphQL(app, prisma);

await startService(app, port, async () => {
  await registerCadencesRoutes(app, cadences);
  await registerRepStepsRoutes(app, createRepStepsService(prisma));
  await registerEnrollmentsRoutes(app, enrollments);
  await registerInternalRoutes(app, enrollments);
});
