import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import { createService, enterTenantScope, startService, globalErrorHandler, registerHealthRoutes, checkDatabase } from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { NexusConsumer, NexusProducer, TOPICS } from '@nexus/kafka';
import { getPrisma, getPingClient } from './prisma.js';
import { tenantBound } from './consumers-tenant-bound.js';
import { createTerritoriesService } from './services/territories.service.js';
import { registerTerritoriesRoutes } from './routes/territories.routes.js';
import { registerTerritoryInternalRoutes } from './routes/internal.routes.js';
import { registerGraphQL } from './graphql/index.js';

startTracing({ serviceName: 'territory-service' });
const port = parseInt(process.env.PORT ?? '3019', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'territory-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
});

const prisma = getPrisma();
// The client the request path uses: every query in a transaction that binds
// app.current_tenant_id, so the policy on each tenant-scoped table admits the row.
// The extension client above cannot do that on its own; it only narrows a WHERE.
const producer = new NexusProducer('territory-service');
const consumer = new NexusConsumer('territory-service-routing');
const territories = createTerritoriesService(prisma, producer);

/**
 * Bind the request's tenant for the tenant-bound client.
 *
 * This replaces the service-local AsyncLocalStorage that only the removed Prisma
 * extension read. `requestContext.tenantId` is set from the verified JWT on an
 * ordinary route and from `x-tenant-id` under the service token on an internal
 * one; `request.user.tenantId` is the fallback. A request with neither binds
 * nothing and the client refuses rather than running unscoped.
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

await app.register(rateLimit, {
  global: true,
  max: 300,
  timeWindow: '1 minute',
  errorResponseBuilder: (_req: any, context: any) => ({
    success: false,
    error: 'RATE_LIMIT_EXCEEDED',
    message: `Too many requests. Retry after ${context.after}.`,
  }),
});
registerHealthRoutes(app, 'territory-service', [() => checkDatabase(getPingClient() as any)]);
app.setErrorHandler(globalErrorHandler);

await registerTerritoriesRoutes(app, territories);
await registerTerritoryInternalRoutes(app, territories);
await producer.connect().catch(() => undefined);
await consumer.subscribe([TOPICS.LEADS, TOPICS.ACCOUNTS]).catch(() => undefined);

// lead.created → evaluate territory rules, assign owner, call CRM back.
// Fail-open: any error is logged, never rethrown, so the consumer loop survives.
consumer.on('lead.created', tenantBound('lead.created', async (event) => {
  try {
    const lead = event.payload as Record<string, unknown>;
    // CRM has already taken responsibility for manual/automatic routing. A
    // second pass would advance round robin and could replace a chosen owner.
    if (lead.routingManagedByCrm === true) return;
    // leads-service emits `leadId`; internal route passes `id`. Support both.
    const leadId = String(lead.leadId ?? lead.id ?? '');
    if (!leadId) return;
    const assigned = await territories.assignRecord(event.tenantId, 'LEAD', leadId, { ...lead, id: leadId });
    if (assigned?.assignedOwnerId) {
      const res = await fetch(`${process.env.CRM_SERVICE_URL}/api/v1/internal/leads/${leadId}/owner`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
          'x-tenant-id': event.tenantId,
        },
        body: JSON.stringify({ ownerId: assigned.assignedOwnerId, territoryId: assigned.territory?.id }),
      });
      if (!res.ok) {
        console.warn(`[TerritoryConsumer] lead owner callback failed: ${res.status} ${await res.text().catch(() => '')}`);
      }
    }
  } catch (err: any) {
    console.warn('[TerritoryConsumer] lead.created handler error:', err?.message);
  }
}));

// account.created → evaluate territory rules, assign owner, call CRM back.
// Mirrors the lead path: the routing ledger + account.routed event still fire
// inside assignRecord, and now the chosen owner is also written to the account
// via crm-service's internal account-owner endpoint. Fail-open.
consumer.on('account.created', tenantBound('account.created', async (event) => {
  try {
    const account = event.payload as Record<string, unknown>;
    const accountId = String(account.accountId ?? account.id ?? '');
    if (!accountId) return;
    const assigned = await territories.assignRecord(event.tenantId, 'ACCOUNT', accountId, { ...account, id: accountId });
    if (assigned?.assignedOwnerId) {
      const res = await fetch(`${process.env.CRM_SERVICE_URL}/api/v1/internal/accounts/${accountId}/owner`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-service-token': process.env.INTERNAL_SERVICE_TOKEN ?? '',
          'x-tenant-id': event.tenantId,
        },
        body: JSON.stringify({ ownerId: assigned.assignedOwnerId }),
      });
      if (!res.ok) {
        console.warn(`[TerritoryConsumer] account owner callback failed: ${res.status} ${await res.text().catch(() => '')}`);
      }
    }
  } catch (err: any) {
    console.warn('[TerritoryConsumer] account.created handler error:', err?.message);
  }
}));

await consumer.start().catch(() => undefined);

app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch { /* ignore */ }
  try { await consumer.disconnect(); } catch { /* ignore */ }
});

await registerGraphQL(app, prisma);

await startService(app, port, async () => {});
