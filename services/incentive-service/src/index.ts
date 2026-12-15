import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, startService, globalErrorHandler, registerHealthRoutes, checkDatabase, enterTenantScope } from '@nexus/service-utils';
import { NexusConsumer } from '@nexus/kafka';
import { getPrisma, getScopedPrisma } from './prisma.js';
import { createContestsService } from './services/contests.service.js';
import { createBadgesService } from './services/badges.service.js';
import { createMetricsService } from './services/metrics.service.js';
import { createCommissionService } from './services/commission.service.js';
import { startIncentiveConsumers } from './consumers.js';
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
// The request path and the Kafka handlers query through the tenant-scoped client; the plain
// client stays for boot-time seeding, which runs with no tenant in scope.
const scopedPrisma = getScopedPrisma();
const contests = createContestsService(scopedPrisma);
const badges = createBadgesService(scopedPrisma);
const metrics = createMetricsService(scopedPrisma);
const commission = createCommissionService(scopedPrisma);
const consumer = new NexusConsumer('incentive-service');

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

registerHealthRoutes(app, 'incentive-service', [() => checkDatabase(prisma)]);

await badges.seedSystemBadges().catch((err) => {
  app.log.warn({ err }, 'seedSystemBadges failed; continuing');
});

// Event-driven contest metrics + badge counters. Guarded so unavailable
// Kafka/DB cannot crash boot: subscribe/start are best-effort, and each
// handler isolates its own failures (see consumers.ts).
await startIncentiveConsumers(consumer, { contests, badges, metrics, commission }, app.log);

// Fallback: periodic leaderboard rank refresh in case events were missed
// (Kafka downtime, replayed offsets, etc.). Event-driven updates remain primary.
let stopContestWorker: (() => void) | undefined;
try {
  stopContestWorker = contests.startContestWorker();
} catch (err) {
  app.log.warn({ err }, 'periodic contest worker failed to start');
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
