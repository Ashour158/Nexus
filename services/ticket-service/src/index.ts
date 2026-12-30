import { registerReferenceRepair } from '@nexus/service-utils';
import { startMergeConsumer } from './consumers/account-merge.js';
import { registerPublicObjectReads } from './routes/public-object-reads.js';
import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import {
  createService,
  startService,
  globalErrorHandler,
  registerHealthRoutes,
  checkDatabase,
} from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { NexusProducer, startConsumerWithRetry } from '@nexus/kafka';
import { getPrisma, getPinClient, tenantAls } from './prisma.js';
import { createTenantScopedClient, enterTenantScope } from '@nexus/service-utils';
import { createTicketsService } from './services/tickets.service.js';
import { registerTicketRoutes } from './routes/tickets.routes.js';
import { registerSlaRoutes } from './routes/sla.routes.js';
import { registerEntitlementRoutes } from './routes/entitlements.routes.js';
import { registerInternalPortalRoutes } from './routes/internal-portal.routes.js';
import { registerCsatRoutes } from './routes/csat.routes.js';
import { registerQueueRoutes } from './routes/queues.routes.js';
import { registerArticleLinkRoutes } from './routes/article-links.routes.js';
import { createCsatService } from './services/csat.service.js';
import { createQueuesService } from './services/queues.service.js';
import { createArticleLinksService } from './services/article-links.service.js';

startTracing({ serviceName: 'ticket-service' });
const port = parseInt(process.env.PORT ?? '3029', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'ticket-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
/**
 * Every request-path query goes through a client that binds
 * `app.current_tenant_id` inside the transaction it runs in, so Postgres RLS
 * policies have something to match. Without this the service, connected as the
 * non-owner role, returns zero rows and fails every write (see
 * packages/service-utils/src/tenant-scope.ts). The raw client stays for the
 * SLA sweep's tenant enumeration, which is the one cross-tenant read in the
 * service and goes through the SECURITY DEFINER nexus_active_tenants() function
 * rather than through an unbound table scan.
 */
const scopedPrisma = createTenantScopedClient(prisma);
// Raw (non-tenant-extended) client: used only to call nexus_active_tenants().
const pinClient = getPinClient() as unknown as typeof prisma;
const producer = new NexusProducer('ticket-service');
const accountMerge = await startConsumerWithRetry({
  name:'Support account merges', start:()=>startMergeConsumer(scopedPrisma), log:app.log,
});
app.addHook('onClose',async()=>accountMerge.stop());
const tickets = createTicketsService(scopedPrisma, producer, pinClient);

// Bridge Fastify request-context tenantId into Prisma tenant ALS (defense-in-depth).
app.addHook('preHandler', async (request) => {
  const tenantId = (request as any).requestContext?.get('tenantId');
  if (tenantId) tenantAls.enterWith({ tenantId });
  // Bind the same tenant for the RLS session, so the scoped client's
  // transactions carry app.current_tenant_id.
  const user = (request as any).user as { tenantId?: string; sub?: string } | undefined;
  if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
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

registerReferenceRepair(app, 'ticket-service', scopedPrisma);
registerHealthRoutes(app, 'ticket-service', [() => checkDatabase(prisma as any)]);
app.setErrorHandler(globalErrorHandler);

await registerPublicObjectReads(app, prisma);
await registerTicketRoutes(app, tickets);
await registerSlaRoutes(app, tickets);
await registerEntitlementRoutes(app, tickets);
await registerInternalPortalRoutes(app, prisma, tickets);
// Service depth: CSAT capture + report, omnichannel queues/routing, and the
// knowledge-base links on a ticket. CSAT's public respond route is authorised by
// its unguessable token (see isPublicRoute in @nexus/service-utils).
await registerCsatRoutes(app, tickets, createCsatService(scopedPrisma, pinClient));
await registerQueueRoutes(app, createQueuesService(scopedPrisma));
await registerArticleLinkRoutes(app, createArticleLinksService(scopedPrisma));

// Kafka producer is best-effort: if the broker is down we keep serving requests.
try {
  await producer.connect();
  app.log.info('Kafka producer connected');
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed; continuing without event publishing');
}

// SLA breach poller — evaluates due dates and emits `ticket.sla.breached`.
// Cross-tenant scan (no request context), guarded so a slow run never overlaps.
const SLA_POLL_MS = parseInt(process.env.SLA_POLL_INTERVAL_MS ?? '60000', 10);
let slaRunning = false;

// Start the sweep only once it can name the tenants it is supposed to walk, and say
// which of the two happened. The one cross-tenant read in this path is
// nexus_active_tenants('Ticket'); everything else runs per tenant as the application
// role inside a binding. If that function is missing or not granted, every tick
// enumerates nothing, flags nothing and logs nothing, and the service looks like a
// quiet week with no breaches - which is exactly how five sweeps stayed dead through
// nine green gates. The probe is one row; it runs once, here, not per tick.
let slaTenantEnumerationVerified = false;
try {
  await pinClient.$queryRaw`SELECT tenant_id FROM nexus_active_tenants('Ticket') LIMIT 1`;
  slaTenantEnumerationVerified = true;
  app.log.info('SLA breach poller started (tenant enumeration verified)');
} catch (err) {
  app.log.error(
    { err },
    "SLA breach poller NOT started: nexus_active_tenants('Ticket') is not callable, so every tick would enumerate no tenants and flag nothing"
  );
}

const slaTimer = slaTenantEnumerationVerified
  ? setInterval(async () => {
  if (slaRunning) return;
  slaRunning = true;
  try {
    // No runCrossTenant wrapper: the sweep no longer reads across tenants. It
    // enumerates tenant ids through nexus_active_tenants(), then binds each tenant
    // and does its read, claim and history write inside that binding. The wrapper
    // would only have silenced RLS for statements that no longer span tenants.
    const flagged = await tickets.evaluateSlaBreaches();
    if (flagged > 0) app.log.info({ flagged }, 'SLA breach poller flagged tickets');
  } catch (err) {
    app.log.warn({ err }, 'SLA breach poller error');
  } finally {
    slaRunning = false;
  }
}, SLA_POLL_MS)
  : null;
slaTimer?.unref?.();

app.addHook('onClose', async () => {
  if (slaTimer) clearInterval(slaTimer);
  try {
    await producer.disconnect();
  } catch {
    /* ignore */
  }
});

await startService(app, port, async () => {});
