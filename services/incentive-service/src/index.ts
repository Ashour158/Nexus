import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase, createTenantScopedClient, enterTenantScope } from '@nexus/service-utils';
import { NexusConsumer } from '@nexus/kafka';
import { getPrisma } from './prisma.js';
import { createIncentiveSweeper } from './lib/tenant-sweep.js';
import { createContestsService } from './services/contests.service.js';
import { createBadgesService } from './services/badges.service.js';
import { createMetricsService } from './services/metrics.service.js';
import { createCommissionService } from './services/commission.service.js';
import { registerIncentiveConsumers, INCENTIVE_TOPICS } from './consumers.js';
import { registerContestsRoutes } from './routes/contests.routes.js';
import { registerBadgesRoutes } from './routes/badges.routes.js';
import { registerCommissionRoutes } from './routes/commission.routes.js';
import { registerGraphQL } from './graphql/index.js';

startTracing({ serviceName: 'incentive-service' });
const port = parseInt(process.env.PORT ?? '3024', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'incentive-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
// Every read and write on the request, consumer and worker paths goes through the
// tenant-bound client. This service had no tenant extension at all: the tenant
// travelled as a function argument and nothing checked it, so a query with no
// tenantId read across tenants.
const scopedPrisma = createTenantScopedClient(prisma);

// The leaderboard worker asks a cross-tenant question ("which contests are
// running"), so it reads its candidates as nexus_sweeper. If the sweeper cannot be
// built the worker does not start: a sweep that runs and reads nothing is worse
// than one that is visibly not running.
const sweep = await createIncentiveSweeper(app.log as any).catch((err) => {
  app.log.error({ err }, 'incentive-service: cross-tenant sweeper unavailable (SWEEPER_DATABASE_URL or its grants); leaderboards will NOT refresh');
  return null;
});

const contests = createContestsService(scopedPrisma as any, sweep as any);
const badges = createBadgesService(scopedPrisma as any);
const metrics = createMetricsService(scopedPrisma as any);
const commission = createCommissionService(scopedPrisma as any);
const consumer = new NexusConsumer('incentive-service');

// Bind the request's tenant for the RLS session, after the JWT hook has run.
// `requestContext.tenantId` is set from the verified JWT on an ordinary route and
// from `x-tenant-id` under the service token on an internal one;
// `request.user.tenantId` is the fallback. A request with neither binds nothing
// and the client refuses rather than running unscoped.
app.addHook('preHandler', async (request) => {
  const ctx = (request as any).requestContext;
  const fromContext = ctx?.get?.('tenantId');
  const user = (request as any).user;
  const tenantId = typeof fromContext === 'string' && fromContext ? fromContext : user?.tenantId;
  if (typeof tenantId === 'string' && tenantId) {
    enterTenantScope({ tenantId, userId: user?.sub ?? ctx?.get?.('userId') });
  }
});

app.setErrorHandler(globalErrorHandler);
registerHealthRoutes(app, 'incentive-service', [() => checkDatabase(prisma)]);

await badges.seedSystemBadges().catch((err) => {
  app.log.warn({ err }, 'seedSystemBadges failed; continuing');
});

// Event-driven contest metrics + badge counters. Guarded so unavailable
// Kafka/DB cannot crash boot: subscribe/start are best-effort, and each
// handler isolates its own failures (see consumers.ts).
registerIncentiveConsumers(consumer, { contests, badges, metrics, commission });
await consumer.subscribe([...INCENTIVE_TOPICS]).catch((err) => {
  app.log.warn({ err }, 'Kafka subscribe failed; contest metrics will rely on the periodic fallback');
});
await consumer.start().catch((err) => {
  app.log.warn({ err }, 'Kafka consumer start failed; contest metrics will rely on the periodic fallback');
});

// Fallback: periodic leaderboard rank refresh in case events were missed
// (Kafka downtime, replayed offsets, etc.). Event-driven updates remain primary.
let stopContestWorker: (() => void) | undefined;
if (sweep) {
  try {
    stopContestWorker = contests.startContestWorker();
  } catch (err) {
    app.log.warn({ err }, 'periodic contest worker failed to start');
  }
}

app.addHook('onClose', async () => {
  try { stopContestWorker?.(); } catch { /* ignore */ }
  try { await consumer.disconnect(); } catch { /* ignore */ }
});

await registerGraphQL(app, scopedPrisma);

await startService(app, port, async () => {
  await registerContestsRoutes(app, contests);
  await registerBadgesRoutes(app, badges);
  await registerCommissionRoutes(app, commission);
});
