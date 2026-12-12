import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, enterTenantScope, startService, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import { registerRoutes } from './routes/index.js';
import { registerInternalDocumentRoutes } from './routes/internal.routes.js';
import { registerGraphQL } from './graphql/index.js';
import { getPrisma, getPingClient } from './prisma.js';

startTracing({ serviceName: 'document-service' });
const port = parseInt(process.env.PORT ?? '3016', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'document-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();

/**
 * Bind the request's tenant for the tenant-bound client.
 *
 * This replaces the service-local AsyncLocalStorage that only the removed Prisma
 * extension read. `requestContext.tenantId` is set from the verified JWT on an
 * ordinary route and from `x-tenant-id` under the service token on an internal one;
 * `request.user.tenantId` is the fallback. A request with neither binds nothing and
 * the client refuses rather than running unscoped.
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

registerHealthRoutes(app, 'document-service', [() => checkDatabase(getPingClient() as any)]);

await registerRoutes(app, prisma as unknown as Parameters<typeof registerRoutes>[1]);
await registerInternalDocumentRoutes(app);
await registerGraphQL(app, prisma);

await startService(app, port, async () => { /* routes already registered above */ });
