import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import rateLimit from '@fastify/rate-limit';
import {
  checkDatabase,
  createService,
  enterTenantScope,
  globalErrorHandler,
  registerHealthRoutes,
  startService,
} from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { PrismaClient } from '../../../node_modules/.prisma/blueprint-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createBlueprintPrisma } from './prisma.js';
import { createPlaybooksService } from './services/playbooks.service.js';
import { createTemplatesService } from './services/templates.service.js';
import { createValidationService } from './services/validation.service.js';
import { registerBlueprintInternalRoutes } from './routes/internal.routes.js';
import { registerPlaybooksRoutes } from './routes/playbooks.routes.js';
import { registerTemplatesRoutes } from './routes/templates.routes.js';
import { registerValidationRoutes } from './routes/validation.routes.js';
import { registerTransitionsRoutes } from './routes/transitions.routes.js';
import { registerGraphQL } from './graphql/index.js';
import { startDealStageConsumer } from './consumers/deal-stage.consumer.js';
import { createTransitionsService } from './services/transitions.service.js';
import { startSlaPoller } from './workers/sla-poller.js';

startTracing({ serviceName: 'blueprint-service' });
// The health probe's own client. A health check has no tenant, so it must not go
// through the tenant-bound client. It is deliberately unscoped and used for two
// things, both unscoped by nature rather than by convenience: the health probe, and
// the SLA sweep's tenant list plus its capability probe.
const prismaHealth = new PrismaClient({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10 }),
    },
  },
});
const prisma = createBlueprintPrisma(prismaHealth);
const producer = new NexusProducer('blueprint-service');

const port = Number(process.env.PORT ?? 3013);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'blueprint-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:3100')
    .split(',')
    .map((s) => s.trim()),
});
await app.register(rateLimit, {
  global: true,
  max: 300,
  timeWindow: '1 minute',
  errorResponseBuilder: (_req, context) => ({
    success: false,
    error: 'RATE_LIMIT_EXCEEDED',
    message: `Too many requests. Retry after ${context.after}.`,
  }),
});

registerHealthRoutes(app, 'blueprint-service', [() => checkDatabase(prismaHealth)]);
app.setErrorHandler(globalErrorHandler);

/**
 * Bind the request's tenant for the tenant-scoped client. `createService` has
 * already verified the JWT and put the claims on `request.user`, so this reads a
 * verified tenant and never a header. Registered before the routes and the
 * GraphQL subgraph below: a Fastify hook does not reach routes registered before
 * it. A request with no verified user binds no scope, and a query that runs
 * without one now refuses rather than returning every tenant's rows.
 */
app.addHook('preHandler', async (request) => {
  const user = (request as unknown as { user?: { tenantId?: string; sub?: string } }).user;
  if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
});

try {
  await producer.connect();
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed');
}

// Deal stage-change consumer: executes playbook stage entryActions on
// `deal.stage_changed`. Guarded so a Kafka/DB outage never stops the service
// from booting or serving HTTP.
let dealStageConsumer: Awaited<ReturnType<typeof startDealStageConsumer>> | null = null;
try {
  dealStageConsumer = await startDealStageConsumer(prisma, producer, app.log);
  app.log.info('Deal stage consumer started (playbook entry actions)');
} catch (err) {
  app.log.warn({ err }, 'Deal stage consumer failed to start; continuing without stage-entry actions');
}

// SLA breach poller: scans BlueprintRecordState across all tenants for elapsed
// SLA clocks, emits `blueprint.sla.breached`, and runs each transition's
// escalation config.
//
// It needs to know which tenants have work, which no tenant-scoped client can
// answer, so the worker asks `nexus_active_tenants('BlueprintRecordState')` and
// then does every read and write inside that tenant's scope through the
// tenant-scoped client. No sweeper role is involved and no cross-tenant client is
// built: this was the last caller of `createCrossTenantClient`, and the helper goes
// with it.
//
// The poller is optional: a service that cannot start its sweep still serves HTTP.
// But the failure is logged at error level with the reason, because "SLA
// escalation is not running" is not a warning-shaped fact.
let slaPoller: Awaited<ReturnType<typeof startSlaPoller>> | null = null;
try {
  slaPoller = await startSlaPoller(prisma, prismaHealth, producer, app.log);
  app.log.info('Blueprint SLA poller started (tenant walk via nexus_active_tenants)');
} catch (err) {
  app.log.error(
    { err },
    'Blueprint SLA poller NOT started: the tenant enumeration failed. SLA breaches will not be detected or escalated until this is fixed.'
  );
}

app.addHook('onClose', async () => {
  try {
    await producer.disconnect();
  } catch {
    /* ignore */
  }
  try {
    await dealStageConsumer?.disconnect();
  } catch {
    /* ignore */
  }
  try {
    slaPoller?.stop();
  } catch {
    /* ignore */
  }
  await prismaHealth.$disconnect();
});

const playbooks = createPlaybooksService(prisma, producer);
const templates = createTemplatesService(prisma);
const validation = createValidationService(prisma);
const transitions = createTransitionsService(prisma, producer, app.log);

await registerGraphQL(app, prisma);

await startService(app, port, async (a) => {
  await registerBlueprintInternalRoutes(a, validation);
  await registerPlaybooksRoutes(a, playbooks);
  await registerTemplatesRoutes(a, templates);
  await registerValidationRoutes(a, validation);
  await registerTransitionsRoutes(a, transitions);
});