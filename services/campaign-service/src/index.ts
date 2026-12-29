import { registerReferenceRepair } from '@nexus/service-utils';
import 'dotenv/config';
import { approvedAddress, checkAudience } from './services/eligibility.js';
import { caller } from './caller.js';
import { createSegmentsService } from './services/segments.service.js';
import { createHttpRecordSource, createMetadataFieldCatalog } from './segmentation/record-source.js';
import { createJourneysService } from './services/journeys.service.js';
import { createHttpJourneyEngine } from './journeys/engine-port.js';
import { createAttributionService } from './services/attribution.service.js';
import { registerSegmentsRoutes } from './routes/segments.routes.js';
import { registerJourneysRoutes } from './routes/journeys.routes.js';
import { registerAttributionRoutes } from './routes/attribution.routes.js';
import { startTracing } from '@nexus/service-utils/tracing';
import { activeTenants } from '@nexus/service-utils/prisma-tenant';
import { externalProvidersEnabled, rawClientOf, runInTenantScope, createService, enterTenantScope, startService, globalErrorHandler, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { NexusConsumer, NexusProducer, startConsumerWithRetry, TOPICS } from '@nexus/kafka';
import { getPrisma, getPingClient } from './prisma.js';
import { tenantBound } from './consumers-tenant-bound.js';
import { createCampaignsService } from './services/campaigns.service.js';
import { createMembersService } from './services/members.service.js';
import { createMetricsService } from './services/metrics.service.js';
import { createEngagementService } from './services/engagement.service.js';
import { registerCampaignsRoutes } from './routes/campaigns.routes.js';
import { registerMembersRoutes } from './routes/members.routes.js';
import { registerMetricsRoutes } from './routes/metrics.routes.js';

startTracing({ serviceName: 'campaign-service' });
const port = parseInt(process.env.PORT ?? '3025', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'campaign-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
// The client the request path uses: every query runs in a transaction that binds
// app.current_tenant_id, so the policy on each tenant-scoped table admits the row.
const producer = new NexusProducer('campaign-service');

const campaigns = createCampaignsService(prisma, producer);
const members = createMembersService(prisma, producer, checkAudience, createHttpRecordSource());
const metrics = createMetricsService(prisma);
const engagement = createEngagementService(prisma);

const segments = createSegmentsService(prisma, {
  addMembers: members.add,
  records: createHttpRecordSource(),
  fields: createMetadataFieldCatalog(),
});
const journeys = createJourneysService(prisma, {
  engine: createHttpJourneyEngine(),
  contacts: tenantId => createHttpRecordSource().list(tenantId, 'contact', true),
  eligible: async (tenantId, id) => {
    const email = await approvedAddress(tenantId, 'CONTACT', id);
    return !!email && !(await members.excluded(tenantId, [email])).length;
  },
});
const attribution = createAttributionService(prisma);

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
 * ordinary route and from `x-tenant-id` under the service token on an internal
 * one; `request.user.tenantId` is the fallback. A request with neither binds
 * nothing and the client refuses rather than running unscoped.
 */
app.addHook('preHandler', async (request) => {
  const ctx = (request as any).requestContext;
  const fromContext = ctx?.get?.('tenantId');
  const user = (request as any).user;
  const tenantId = typeof fromContext === 'string' && fromContext ? fromContext : user?.tenantId;
  if (typeof tenantId === 'string' && tenantId) {
    caller.enterWith(request.headers.authorization);
    enterTenantScope({ tenantId, userId: user?.sub ?? ctx?.get?.('userId') });
  }
});

registerReferenceRepair(app, 'campaign-service', prisma);
registerHealthRoutes(app, 'campaign-service', [() => checkDatabase(getPingClient() as any)]);
app.setErrorHandler(globalErrorHandler);

await producer.connect().catch(() => undefined);
const engagementConsumer = startConsumerWithRetry({
  name: 'campaign-service-events',
  log: app.log,
  start: async () => {
    const consumer = new NexusConsumer('campaign-service-events');
    await consumer.subscribe([TOPICS.EMAILS, TOPICS.DEALS], true);

    consumer.on('campaign.delivery.recorded', tenantBound('campaign.delivery.recorded', event =>
      engagement.handleReceipt(event as never)));

    // Inbound email engagement → CampaignMember status + timestamps.
    for (const t of ['email.sent', 'email.opened', 'email.clicked'] as const) {
      consumer.on(t, tenantBound(t, (event) => engagement.handleEmailEvent(t, event as any)));
    }
    // Deal attribution → mark member CONVERTED + stamp convertedDealId.
    consumer.on('deal.won', tenantBound('deal.won', event => engagement.handleDealEvent('deal.won', event as never)));
    await consumer.start();
    return consumer;
  },
});

// Timed delivery is opt-in, including after an operator reconnects providers.
let scanning = false;
async function launchDue() {
  if (scanning) return;
  scanning = true;
  try {
    const dueAt = new Date();
    const tenants = await activeTenants(rawClientOf(prisma as object), 'Campaign');
    for (const tenantId of tenants) {
      await runInTenantScope({ tenantId }, async () => {
        const pending = await prisma.campaign.findMany({
          where: { tenantId, deletedAt: null, status: 'SCHEDULED', scheduledAt: { lte: dueAt } },
          select: { id: true }, orderBy: { scheduledAt: 'asc' }, take: 100,
        });
        for (const { id } of pending) {
          await campaigns.send(tenantId, id, dueAt).catch(err =>
            app.log.error({ err, tenantId, id }, 'Scheduled campaign needs review'));
        }
      }).catch(err => app.log.error({ err, tenantId }, 'Campaign scan failed'));
    }
  } finally { scanning = false; }
}
const launcher = externalProvidersEnabled() && process.env.NEXUS_SCHEDULED_CAMPAIGNS === 'true'
  ? setInterval(() => void launchDue().catch(err => app.log.error({ err }, 'Campaign scheduler failed')), 60_000) : null;
launcher?.unref();

app.addHook('onClose', async () => {
  if (launcher) clearInterval(launcher);
  try { await producer.disconnect(); } catch { /* ignore */ }
  await (await engagementConsumer).stop();
});

await startService(app, port, async () => {
  await registerCampaignsRoutes(app, campaigns);
  await registerMembersRoutes(app, members);
  await registerMetricsRoutes(app, metrics);
  await registerSegmentsRoutes(app, segments);
  await registerJourneysRoutes(app, journeys);
  await registerAttributionRoutes(app, attribution);
});
