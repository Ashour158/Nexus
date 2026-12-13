import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { enterTenantScope, startService, optionalEnv } from '@nexus/service-utils';
import { buildServer } from './server.js';

startTracing({ serviceName: 'billing-service' });

const port = Number(optionalEnv('PORT', '3011'));
const { app, prismaHealth } = await buildServer();

/**
 * Bind the request's tenant for the tenant-bound client.
 *
 * `requestContext.tenantId` is set from the verified JWT on an ordinary route and from
 * `x-tenant-id` under the service token on an internal one. The public Stripe webhook
 * binds nothing here on purpose - it has no tenant to bind, and it discovers one through
 * a pin instead (lib/pinned-lookup.ts). A request with neither binds nothing and the
 * client refuses rather than running unscoped.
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

await startService(app, port, async () => {
  await prismaHealth.$disconnect();
});
