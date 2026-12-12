import 'dotenv/config';
import {
  createService,
  enterTenantScope,
  registerHealthRoutes,
  startService,
  checkDatabase,
  requireEnv,
} from '@nexus/service-utils';
import { startTracing } from '@nexus/service-utils/tracing';
import { NexusProducer } from '@nexus/kafka';
import { createNotesPrisma, getPingClient } from './prisma.js';
import { registerRoutes } from './routes/index.js';

const env = requireEnv(['NOTES_DATABASE_URL', 'JWT_SECRET']);
const port = Number(process.env.PORT ?? '3032');

startTracing({ serviceName: 'notes-service' });

const prisma = createNotesPrisma();

const app = await createService({
  name: 'notes-service',
  port,
  jwtSecret: env.JWT_SECRET,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

/**
 * Bind the request's tenant for the tenant-bound client.
 *
 * This replaces a service-local AsyncLocalStorage that only the removed Prisma
 * extension read. Two sources, in this order, because notes-service serves both
 * and the order is what it did before:
 *   1. `requestContext.tenantId`, which `createService` sets from the verified
 *      JWT on an ordinary route, and from `x-tenant-id` on an internal service
 *      route that presented the service token (server.ts, isInternalServiceRoute);
 *   2. `request.user.tenantId`, the verified claim, as a fallback.
 * A request with neither binds nothing, and the client then refuses the query
 * instead of running it unscoped.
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

registerHealthRoutes(app, 'notes-service', [() => checkDatabase(getPingClient())]);

// Kafka producer for @mention notifications on NOTIFICATIONS topic. Best-effort:
// if Kafka is unavailable the service still boots and note writes still work —
// mention notification is simply skipped.
let producer: NexusProducer | undefined;
try {
  producer = new NexusProducer('notes-service');
  await producer.connect();
} catch (err) {
  app.log.warn({ err }, 'Kafka producer unavailable — @mention notifications disabled');
  producer = undefined;
}

await registerRoutes(app, prisma as any, producer);

await startService(app, port, async () => {
  try {
    await producer?.disconnect();
  } catch {
    /* best-effort */
  }
  await (prisma as any).$disconnect();
});
