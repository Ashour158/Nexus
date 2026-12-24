import { externalProvidersEnabled, requirePermission, PERMISSIONS } from '@nexus/service-utils';
import 'dotenv/config';
import { erpRuntime } from './erp/runtime.js';
import { registerPublicOAuth } from './api-tokens/oauth.routes.js';
import { usesTokenLimit } from './api-tokens/plugin.js';
import { slidingWindow } from './api-tokens/rate-limit.js';
import { startTracing } from '@nexus/service-utils/tracing';
import rateLimit from '@fastify/rate-limit';
import {
  checkDatabase,
  createService,
  createRedisClient,
  createTenantScopedClient,
  enterTenantScope,
  globalErrorHandler,
  registerHealthRoutes,
  startService,
} from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { registerSetupAudit } from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/integration-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createIntegrationPrisma } from './prisma.js';
import { createFieldCrypto } from './lib/crypto.js';
import { createWebhooksService } from './services/webhooks.service.js';
import { createConnectionsService } from './services/connections.service.js';
import { createCatalogService } from './services/catalog.service.js';
import { createSyncService } from './services/sync.service.js';
import { createOauthService } from './services/oauth.service.js';
import { createGoogleCalendarService } from './services/google-calendar.service.js';
import { createMicrosoftCalendarService } from './services/microsoft-calendar.service.js';
import { createGoogleGmailService } from './services/google-gmail.service.js';
import { createGeocodingService } from './services/geocoding.service.js';
import { registerWebhooksRoutes } from './routes/webhooks.routes.js';
import { registerConnectionsRoutes } from './routes/connections.routes.js';
import { registerCatalogRoutes } from './routes/catalog.routes.js';
import { registerSyncRoutes } from './routes/sync.routes.js';
import { registerOauthRoutes } from './routes/oauth.routes.js';
import { registerCalendarRoutes } from './routes/calendar.routes.js';
import { registerEmailRoutes } from './routes/email.routes.js';
import { registerGraphQL } from './graphql/index.js';
import { createPrismaApiTokenStore } from './api-tokens/store.js';
import { registerApiTokenRoutes } from './routes/api-tokens.routes.js';
import { registerPublicApiRoutes } from './routes/public-api.routes.js';
import { registerApiVersionPolicy } from './api-versioning.js';
import { createHttpFinanceGateway } from './services/finance-gateway.js';
import { startDomainMetrics } from './consumers/domain-metrics.consumer.js';
import { startIntegrationEventsConsumer } from './consumers/events.consumer.js';
import { startWebhookDeliveryPoller } from './workers/webhook-delivery.poller.js';

startTracing({ serviceName: 'integration-service' });
const pinClient = new PrismaClient({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.INTEGRATION_DATABASE_URL }),
    },
  },
});
const prisma = createIntegrationPrisma();
// The client the request path uses: every query runs in a transaction that binds
// app.current_tenant_id, so the policy on each tenant-scoped table admits the row.
// `pinClient` stays for the work that has no tenant yet: the health probe and the
// API-token lookup, which is what tells a public request which tenant it is for.
const scopedPrisma = createTenantScopedClient(prisma);
const producer = new NexusProducer('integration-service');

const key = process.env.INTEGRATION_ENCRYPTION_KEY ?? process.env.INTEGRATION_SECRET_KEY;
if (!key || Buffer.byteLength(key, 'utf8') !== 32) {
  throw new Error('Set INTEGRATION_ENCRYPTION_KEY to exactly 32 UTF-8 bytes. Preserve existing encrypted installations.');
}
const crypto = createFieldCrypto(key);

const port = Number(process.env.PORT ?? 3012);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const apiTokenStore = createPrismaApiTokenStore(
  prisma as unknown as Parameters<typeof createPrismaApiTokenStore>[0],
  pinClient
);
const externalRedis = createRedisClient({ enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 1500 });
externalRedis.on('error', () => { /* the token guard reports unavailability as 503 */ });
const usesExternalTokenLimit = usesTokenLimit(apiTokenStore);

const providersEnabled = externalProvidersEnabled();
const app = await createService({
  usesExternalTokenLimit,
  name: 'integration-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:3100')
    .split(',')
    .map((s) => s.trim()),
  // External object routes verify a scoped bearer. The token exchange
  // authenticates a confidential client using HTTP Basic. Both stay outside
  // user JWT handling. Registration and consent still require a user JWT.
  publicPrefixes: ['/api/v1/ext/'],
});
await app.register(rateLimit, {
  global: true,
  allowList: usesExternalTokenLimit,
  max: 300,
  timeWindow: '1 minute',
  errorResponseBuilder: (_req, context) => ({
    success: false,
    error: 'RATE_LIMIT_EXCEEDED',
    message: `Too many requests. Retry after ${context.after}.`,
  }),
});

app.setErrorHandler(globalErrorHandler);

// Bind the request to its tenant: the scope the scoped client reads, so the policy
// on each tenant-scoped table admits the row. Without this every route read zero
// rows under the policies (200 with an empty list, 404 for a row that exists,
// 42501 on a write). Proven against a policied database on 2026-12-15.
app.addHook('preHandler', async (request) => {
  const tenantId = (request as any).requestContext?.get('tenantId');
  if (tenantId) enterTenantScope({ tenantId, userId: (request as any).user?.sub });
});

const webhooks = createWebhooksService({ prisma: scopedPrisma, raw: pinClient, crypto });
const financeGateway = createHttpFinanceGateway();
const connections = createConnectionsService(scopedPrisma, crypto);
const catalog = createCatalogService(scopedPrisma, providersEnabled);
const sync = createSyncService(scopedPrisma, producer, crypto);
const erp = erpRuntime(scopedPrisma, producer, message => app.log.warn(message));
registerHealthRoutes(app, 'integration-service', [() => checkDatabase(pinClient), erp.health]);
const oauth = createOauthService(scopedPrisma, crypto);
const calendar = createGoogleCalendarService(scopedPrisma, crypto);
const microsoftCalendar = createMicrosoftCalendarService(scopedPrisma, crypto, oauth);
const gmail = createGoogleGmailService(scopedPrisma, crypto, oauth);
const geocoding = createGeocodingService(scopedPrisma);

let eventsConsumer: Awaited<ReturnType<typeof startIntegrationEventsConsumer>> | null = null;

try {
  await producer.connect();
  app.log.info('Integration Kafka producer connected');
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed');
}

try {
  if (providersEnabled) eventsConsumer = await startIntegrationEventsConsumer(webhooks, calendar, geocoding);
  if (eventsConsumer) app.log.info('Integration events consumer started');
} catch (err) {
  app.log.warn({ err }, 'Kafka consumer start failed');
}

if (providersEnabled) await erp.start().catch(() => app.log.error('ERP consumer start failed'));

const domainMetrics = await startDomainMetrics().catch((err) => {
  app.log.error({ err }, 'Domain event metrics unavailable');
  return null;
});

// Drive the DB-backed outbound webhook delivery queue. Fail-open: if the poller
// cannot start it must never block the service or its endpoints.
let webhookDeliveryPoller: ReturnType<typeof startWebhookDeliveryPoller> | null = null;
try {
  if (providersEnabled) webhookDeliveryPoller = startWebhookDeliveryPoller(webhooks);
  if (webhookDeliveryPoller) app.log.info('Webhook delivery poller started');
} catch (err) {
  app.log.warn({ err }, 'Webhook delivery poller start failed');
}

app.addHook('onClose', async () => {
  try { webhookDeliveryPoller?.stop(); } catch { /* ignore */ }
  await erp.stop().catch(() => app.log.warn('ERP consumer disconnect failed'));
  await domainMetrics?.disconnect().catch((err) => app.log.warn({ err }, 'Domain metrics disconnect failed'));
  try { await eventsConsumer?.disconnect(); } catch { /* ignore */ }
  try { await producer.disconnect(); } catch { /* ignore */ }
  externalRedis.disconnect();
  await pinClient.$disconnect();
});

registerSetupAudit(app, scopedPrisma);
await registerGraphQL(app, scopedPrisma);

await startService(app, port, async (a) => {
  a.get('/api/v1/integrations/availability', { preHandler: requirePermission(PERMISSIONS.INTEGRATIONS.READ) }, async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send({ success: true, data: {
      externalProvidersEnabled: providersEnabled, deliveryWorkerRunning: Boolean(webhookDeliveryPoller),
      status: providersEnabled ? 'CONFIGURATION_REQUIRED' : 'DISABLED',
    } });
  });
  await registerWebhooksRoutes(a, webhooks);
  await registerConnectionsRoutes(a, connections);
  await registerCatalogRoutes(a, catalog);
  await registerSyncRoutes(a, sync, erp);
  await registerOauthRoutes(a, oauth);
  await registerCalendarRoutes(a, scopedPrisma, calendar, crypto, microsoftCalendar);
  await registerEmailRoutes(a, gmail);
  // Enforced before any external request reaches a handler or a token lookup.
  await registerApiVersionPolicy(a);
  await registerApiTokenRoutes(a, apiTokenStore);
  await registerPublicOAuth(a, prisma, pinClient);
  await registerPublicApiRoutes(a, {
    auth: { store: apiTokenStore, limiter: slidingWindow(externalRedis) },
    redis: externalRedis,
    finance: financeGateway,
    webhooks,
  });
});
