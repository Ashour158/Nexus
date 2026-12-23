import { registerSetupAudit } from '@nexus/service-utils';
import { registerObjectReads } from './routes/public-objects.routes.js';
import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, enterTenantScope, startService } from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { createMetadataClients } from './prisma.js';
import { registerMetadataHealthRoutes } from './routes/health.routes.js';
import { registerCustomFieldsRoutes } from './routes/custom-fields.routes.js';
import { registerTagsRoutes } from './routes/tags.routes.js';
import { registerValidationRulesRoutes } from './routes/validation-rules.routes.js';
import { registerCodingRoutes } from './routes/coding.routes.js';
import { registerCustomModulesRoutes } from './routes/custom-modules.routes.js';
import { registerGlobalSetsRoutes } from './routes/global-sets.routes.js';
import { registerFeatureFlagsRoutes } from './routes/feature-flags.routes.js';
import { registerLayoutsRoutes } from './routes/layouts.routes.js';
import { registerRelatedListsRoutes } from './routes/related-lists.routes.js';
import { registerConfigRoutes } from './routes/config.routes.js';
import { registerTranslationsRoutes } from './routes/translations.routes.js';
import { registerCustomButtonsRoutes } from './routes/custom-buttons.routes.js';
import { registerEnvironmentsRoutes } from './routes/environments.routes.js';
import { registerPromotionsRoutes } from './routes/promotions.routes.js';
import { registerGraphQL } from './graphql/index.js';
// REMOVED: Self-consuming sync consumer (anti-pattern). A service must not consume
// its own events to update its own database — the write path already does that.
// If read-models are needed, use a dedicated consumer service (e.g. search-service).

startTracing({ serviceName: 'metadata-service' });
const port = Number(process.env.PORT ?? 3004);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({ name: 'metadata-service', port, jwtSecret, corsOrigins: ['http://localhost:3000'] });

const { prisma, healthPrisma } = createMetadataClients();
const producer = new NexusProducer('metadata-service');

/**
 * Bind the request's tenant for the tenant-bound client.
 *
 * This replaces the service-local AsyncLocalStorage that only the removed Prisma
 * extension read. Two sources, in this order, because metadata-service serves
 * both and the order is what it did before: `requestContext.tenantId`, which
 * `createService` sets from the verified JWT on an ordinary route and from
 * `x-tenant-id` under the service token on an internal route, and
 * `request.user.tenantId` as a fallback. A request with neither binds nothing,
 * and the client then refuses the query instead of running it unscoped.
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

// registerMetadataHealthRoutes already registers GET /health (with DB checks)
// via registerHealthRoutes internally — do not register it again here.
//
// healthPrisma, not prisma: the probe runs SELECT 1 and has no tenant to bind,
// so it goes through the base client. See createMetadataClients.
registerSetupAudit(app, prisma);
registerMetadataHealthRoutes(app, healthPrisma);

try {
  await producer.connect();
  app.log.info('Kafka producer connected');
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed; continuing without event publishing');
}

app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch (err) { app.log.warn({ err }, 'Producer disconnect failed'); }
});

registerObjectReads(app, prisma);
await registerGraphQL(app, prisma);

await startService(app, port, async () => {
  await registerCustomFieldsRoutes(app, prisma);
  await registerTagsRoutes(app, prisma);
  await registerValidationRulesRoutes(app, prisma);
  await registerCodingRoutes(app, prisma);
  await registerCustomModulesRoutes(app, prisma);
  await registerGlobalSetsRoutes(app, prisma);
  await registerFeatureFlagsRoutes(app, prisma);
  await registerLayoutsRoutes(app, prisma);
  await registerRelatedListsRoutes(app, prisma);
  await registerConfigRoutes(app, prisma);
  await registerTranslationsRoutes(app, prisma);
  await registerCustomButtonsRoutes(app, prisma, producer);
  await registerEnvironmentsRoutes(app, prisma);
  await registerPromotionsRoutes(app, prisma);
  // Preserve the original direct service URLs and expose the versioned BFF routes.
  await app.register(async (api) => {
    await registerEnvironmentsRoutes(api, prisma);
    await registerPromotionsRoutes(api, prisma);
  }, { prefix: '/api/v1' });
});
