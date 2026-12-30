import { registerReferenceRepair } from '@nexus/service-utils';
import { registerSetupAudit } from '@nexus/service-utils';
import { weeklySampler } from './lib/weekly-pipeline.js';
import { createService, globalErrorHandler, registerHealthRoutes, requireEnv, optionalEnv, checkDatabase } from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/crm-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createCrmPrisma } from './prisma.js';
import { isTenantScopedClient, rawClientOf, enterTenantScope } from '@nexus/service-utils';
import { recordSharingGuard } from './lib/record-sharing-guard.js';
import { registerAllRoutes } from './routes/index.js';
import { registerGraphQL } from './graphql/index.js';
import { startScoringConsumer } from './consumers/scoring.consumer.js';
import { startGdprConsumer } from './consumers/gdpr.consumer.js';
import { startFinanceTimelineConsumer } from './consumers/finance-timeline.consumer.js';
import { startQuoteProjectionConsumer } from './consumers/quote-projection.consumer.js';
import { startEngagementTimelineConsumer } from './consumers/engagement-timeline.consumer.js';
import { NexusProducer } from '@nexus/kafka';
import { startRottenDealsPoller } from './lib/rotten-deals.poller.js';
import { startAiScoringPoller } from './lib/ai/scoring.poller.js';
import { startStaleEnrichmentPoller } from './lib/stale-enrichment.poller.js';
import type { FastifyInstance } from 'fastify';

export async function buildServer(): Promise<{ app: FastifyInstance; prismaHealth: PrismaClient }> {
  const prismaHealth = new PrismaClient({
    datasources: { db: { url: buildDatabaseUrl({ connectionLimit: 1, poolTimeout: 5 }) } },
  });
  const producer = new NexusProducer('crm-service');
  const prisma = createCrmPrisma();
  // createCrmPrisma already wraps the extension stack in the tenant proxy.
  // A second wrapper prevents jobs from discovering tenants without a session.
  // Only the tenant-ID discovery functions unwrap it. Record reads stay scoped.
  if (!isTenantScopedClient(prisma) || isTenantScopedClient(rawClientOf(prisma))) {
    throw new Error('CRM requires exactly one tenant scope around its Prisma client');
  }
  const scopedPrisma = prisma;
  const env = requireEnv(['DATABASE_URL', 'JWT_SECRET']);
  const jwtSecret = env.JWT_SECRET;

  const app = await createService({
    publicPrefixes: ['/api/v1/desk-bridge/command'],
    name: 'crm-service',
    port: Number(optionalEnv('PORT', '3001')),
    jwtSecret,
    corsOrigins: optionalEnv('CORS_ORIGINS', 'http://localhost:3000')
      .split(',')
      .map((s) => s.trim()),
  });

  registerSetupAudit(app, scopedPrisma);
  registerReferenceRepair(app, 'crm-service', scopedPrisma);
  registerHealthRoutes(app, 'crm-service', [() => checkDatabase(prismaHealth)]);
  app.setErrorHandler(globalErrorHandler);
  // Rate limiting is provided once by createService() (shared, JWT-keyed per
  // tenant+user). A second IP-keyed limiter here double-throttled and collapsed
  // all proxied users into one bucket — removed in favour of the shared one.

  try {
    await producer.connect();
    app.log.info('Kafka producer connected');
  } catch (err) {
    app.log.warn({ err }, 'Kafka producer connect failed; continuing without event publishing');
  }

  // All HTTP replicas still produce events. Exactly one primary owns
  // consumers, background timers and the weekly sampling schedule.
  app.addHook('onClose', async () => {
    try { await producer.disconnect(); } catch { /* ignore */ }
  });
  if (process.env.CRM_HTTP_ONLY === 'true') {
    app.log.info('CRM HTTP replica started without consumers or scheduled jobs');
  } else {
    // Consumers get the scoped client, not the raw one. A Kafka handler has no
    // request: NexusConsumer binds the tenant from the event envelope around each
    // handler, and that binding only reaches Prisma through the scoped client. With
    // the raw client here the consumer path was unisolated, which made this service's
    // isolation claim true of its routes and false of its five consumers.
    const consumerPrisma = scopedPrisma as unknown as Parameters<typeof startScoringConsumer>[0];
    const scoringConsumer = await startScoringConsumer(consumerPrisma).catch((err) => {
      app.log.warn({ err }, 'Scoring consumer failed to start; continuing without scoring stream');
      return null;
    });
    const gdprConsumer = await startGdprConsumer(consumerPrisma).catch((err) => {
      app.log.warn({ err }, 'GDPR consumer failed to start; continuing without GDPR stream');
      return null;
    });
    const financeTimelineConsumer = await startFinanceTimelineConsumer(consumerPrisma, producer).catch((err) => {
      app.log.warn({ err }, 'Finance timeline consumer failed to start; continuing without finance timeline projection');
      return null;
    });
    const engagementTimelineConsumer = await startEngagementTimelineConsumer(consumerPrisma).catch((err) => {
      app.log.warn({ err }, 'Engagement timeline consumer failed to start; continuing without email/portal timeline projection');
      return null;
    });
    const quoteProjectionConsumer = await startQuoteProjectionConsumer(consumerPrisma).catch((err) => {
      app.log.warn({ err }, 'Quote projection consumer failed to start; continuing without quote read-model');
      return null;
    });

    // Stage-gating rotten-deal detector. Guarded so a start failure can never
    // break the service; the interval is unref'd inside the poller.
    let rottenDealsPoller: ReturnType<typeof startRottenDealsPoller> | null = null;
    try {
      const intervalRaw = optionalEnv('ROTTEN_DEALS_INTERVAL_MS', '');
      const intervalMs = intervalRaw ? Number(intervalRaw) : undefined;
      rottenDealsPoller = startRottenDealsPoller(scopedPrisma, producer, {
        pinClient: prisma,
        intervalMs: intervalMs && Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : undefined,
      });
      app.log.info('Rotten-deals poller started');
    } catch (err) {
      app.log.warn({ err }, 'Rotten-deals poller failed to start; continuing without stage-gating');
    }

    // Explainable predictive AI (re)scoring poller. Guarded identically; disabled
    // by setting AI_SCORING_INTERVAL_MS=0.
    let aiScoringPoller: ReturnType<typeof startAiScoringPoller> | null = null;
    try {
      const aiIntervalRaw = optionalEnv('AI_SCORING_INTERVAL_MS', '');
      const aiIntervalMs = aiIntervalRaw ? Number(aiIntervalRaw) : undefined;
      if (aiIntervalMs !== 0) {
        aiScoringPoller = startAiScoringPoller(scopedPrisma, producer, {
          pinClient: prisma,
          intervalMs:
            aiIntervalMs && Number.isFinite(aiIntervalMs) && aiIntervalMs > 0 ? aiIntervalMs : undefined,
        });
        app.log.info('AI scoring poller started');
      }
    } catch (err) {
      app.log.warn({ err }, 'AI scoring poller failed to start; continuing without AI (re)scoring');
    }

    // Scheduled re-enrichment of stale accounts/contacts. Guarded identically;
    // disabled by setting STALE_ENRICHMENT_INTERVAL_MS=0. The poller itself
    // no-ops when no enrichment provider key is configured.
    let staleEnrichmentPoller: ReturnType<typeof startStaleEnrichmentPoller> | null = null;
    try {
      const seIntervalRaw = optionalEnv('STALE_ENRICHMENT_INTERVAL_MS', '');
      const seIntervalMs = seIntervalRaw ? Number(seIntervalRaw) : undefined;
      const seStaleRaw = optionalEnv('STALE_ENRICHMENT_DAYS', '');
      const seStaleDays = seStaleRaw ? Number(seStaleRaw) : undefined;
      if (seIntervalMs !== 0) {
        staleEnrichmentPoller = startStaleEnrichmentPoller(scopedPrisma, producer, {
          pinClient: prisma,
          intervalMs:
            seIntervalMs && Number.isFinite(seIntervalMs) && seIntervalMs > 0 ? seIntervalMs : undefined,
          staleDays:
            seStaleDays && Number.isFinite(seStaleDays) && seStaleDays > 0 ? seStaleDays : undefined,
        });
        app.log.info('Stale-enrichment poller started');
      }
    } catch (err) {
      app.log.warn({ err }, 'Stale-enrichment poller failed to start; continuing without scheduled enrichment');
    }

    const stopWeeklySampler = weeklySampler(scopedPrisma, prisma);
    app.addHook('onClose', async () => {
      stopWeeklySampler();
      try { await scoringConsumer?.disconnect(); } catch { /* ignore */ }
      try { await gdprConsumer?.disconnect(); } catch { /* ignore */ }
      try { await financeTimelineConsumer?.disconnect(); } catch { /* ignore */ }
      try { await engagementTimelineConsumer?.disconnect(); } catch { /* ignore */ }
      try { await quoteProjectionConsumer?.disconnect(); } catch { /* ignore */ }
      try { rottenDealsPoller?.stop(); } catch { /* ignore */ }
      try { aiScoringPoller?.stop(); } catch { /* ignore */ }
      try { staleEnrichmentPoller?.stop(); } catch { /* ignore */ }
    });
  }

  // Bind the request's tenant for the RLS session. Registered after createService,
  // so the JWT and request-context hooks have already run.
  app.addHook('preHandler', async (request) => {
    const tenantId = (request as unknown as { requestContext?: { get: (k: string) => unknown } })
      .requestContext?.get('tenantId');
    const user = (request as unknown as { user?: { sub?: string } }).user;
    if (typeof tenantId === 'string' && tenantId) {
      enterTenantScope({ tenantId, userId: user?.sub });
    }
  });

  // Record-level sharing on every record sub-route. One hook keyed on the URL
  // shape rather than a guard per tab: it covers routes that do not exist yet,
  // and record-sharing-route-table.test.ts fails when a new /:id/* GET appears
  // under a prefix the guard does not know. Registered after the tenant binding
  // above so request.user and the tenant scope are both in place.
  app.addHook('preHandler', recordSharingGuard(prisma as never));

  await registerAllRoutes(app, scopedPrisma, producer, prisma);
  await registerGraphQL(app, scopedPrisma, producer);

  return { app, prismaHealth };
}
