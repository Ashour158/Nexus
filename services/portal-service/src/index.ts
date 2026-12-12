import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import type { preHandlerAsyncHookHandler } from 'fastify';
import {
  createService,
  startService,
  globalErrorHandler,
  registerHealthRoutes,
  checkDatabase,
  tenantScopeMiddleware,
} from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { getPrisma, getScopedPrisma } from './prisma.js';
import { createPortalService } from './services/portal.service.js';
import { createPortalAccountService } from './services/portal-account.service.js';
import { createPortalSelfServiceService } from './services/portal-selfservice.service.js';
import { registerRoutes } from './routes/index.js';
import { registerGraphQL } from './graphql/index.js';

startTracing({ serviceName: 'portal-service' });
const port = parseInt(process.env.PORT ?? '3022', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'portal-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
  // Customer-facing portal routes are consumed via a share token in the URL
  // (`GET /portal/:token`, plus /accept, /reject, /download) and carry NO
  // end-user JWT. They must bypass the global JWT preHandler; the token itself
  // is validated (existence + expiry) inside the portal service. The admin/CRUD
  // routes live under `/api/v1/portal/...`, which does NOT match this prefix and
  // therefore remains JWT- + permission-protected.
  //
  // The token routes resolve their tenant from the row the token names (a
  // read-only pin policy admits exactly that row) and bind it for everything
  // after it. See prisma/migrations/20261210140000_public_surface_policies.
  publicPrefixes: ['/portal/'],
});

// Bind every authenticated request to its tenant. Registered after createService
// so it runs after the JWT preHandler has populated request.user; it does nothing
// for requests without a tenant (health, docs, and the public /portal/* routes,
// which bind their own scope from the token or the portal session).
// tenantScopeMiddleware is typed against the narrow request shape it reads
// (user.tenantId / user.sub). Fastify's request.user is the @fastify/jwt default
// union, so the two do not line up. Narrow at this boundary with an explicit cast
// rather than widening the shared type, which every service depends on.
app.addHook('preHandler', tenantScopeMiddleware() as unknown as preHandlerAsyncHookHandler);

const prisma = getPrisma();
// The client every route uses. With row-level policies on, the plain client is
// NOT an escape from them: it is the same app role, so a query without a tenant
// binding matches nothing. The scoped client binds one per transaction.
const scopedPrisma = getScopedPrisma();

// Best-effort event producer so portal engagement (view / accept / reject /
// download) reaches the internal CRM timeline. Fail-open: if the broker is
// unreachable, the service still starts and portal endpoints keep working.
const producer = new NexusProducer('portal-service');
try {
  await producer.connect();
  app.log.info('Kafka producer connected');
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed; continuing without event publishing');
}
app.addHook('onClose', async () => {
  try {
    await producer.disconnect();
  } catch (err) {
    app.log.warn({ err }, 'Producer disconnect failed');
  }
});

app.setErrorHandler(globalErrorHandler);
// The readiness probe runs on the UNscoped client. A probe arrives with no JWT,
// so there is no tenant in scope, and on the bound client `SELECT 1` refuses:
// the container then answers 503 and looks crashed while it is perfectly healthy.
// This client is used for the probe and nothing else.
registerHealthRoutes(app, 'portal-service', [() => checkDatabase(getPrisma())]);

const portalSvc = createPortalService(scopedPrisma, prisma, producer);
const portalAccountSvc = createPortalAccountService(scopedPrisma, prisma);
const portalSelfServiceSvc = createPortalSelfServiceService(scopedPrisma, producer);

await registerGraphQL(app, prisma);

await startService(app, port, async () => {
  await registerRoutes(app, portalSvc, portalAccountSvc, portalSelfServiceSvc);
});
