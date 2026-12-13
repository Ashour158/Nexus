import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FinancePrisma } from '../prisma.js';
import { enterTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';

/**
 * Internal rates API — the read-only currency and exchange-rate surface the mesh
 * needs.
 *
 * Why this exists: analytics-service, crm-service and planning-service all read
 * `/api/v1/currencies` and `/api/v1/exchange-rates` on the user routes with the
 * mesh token as a Bearer. Those routes authorise a person by JWT and permission,
 * and the shared token is not one, so every call was 401'd. Two of the three
 * swallowed it into a fallback that converts 1:1 and looks like data; the third
 * failed loudly. A 1:1 conversion is not a degraded conversion, it is a wrong
 * number in a forecast.
 *
 * Scope, deliberately: the two reads only. No currency writes, no rate writes -
 * creating a currency or an exchange rate stays a human action on the user route.
 *
 * Trust model: `x-service-token`, the same header the other internal routes use,
 * with the tenant from `x-tenant-id`. It cannot choose a tenant from the body.
 */
function serviceTokenOk(request: FastifyRequest): boolean {
  const expected = process.env.INTERNAL_SERVICE_TOKEN;
  const presented = request.headers['x-service-token'];
  return Boolean(expected && typeof presented === 'string' && presented === expected);
}

function tenantIdFromRequest(request: FastifyRequest): string | undefined {
  const header = request.headers['x-tenant-id'];
  return typeof header === 'string' && header.length > 0 ? header : undefined;
}

export async function registerInternalRatesRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  await app.register(
    async (r) => {
      // Bind the tenant for the whole request, once the caller is authenticated.
      //
      // The handlers below each verify the internal service token themselves and
      // answer 401 - that stays where it is. What none of them did was put a tenant
      // in scope, and finance-service's client is the tenant-scoped one, so every
      // internal call that touched a tenant row answered 500 'ran with no tenant in
      // scope'. The token authenticates the CALLER; it says nothing about which
      // tenant the work belongs to, and that is what this reads.
      //
      // `enterTenantScope` is the request-path seeder: it enters the scope for the
      // rest of this request's async context, so the handler and everything it
      // awaits run bound. A hook that runs for an unauthenticated caller binds
      // nothing, and the handler still answers 401 before it touches a row.
      r.addHook('preHandler', async (request) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) return;
        const tenantId = tenantIdFromRequest(request);
        if (tenantId) enterTenantScope({ tenantId });
      });

      r.get('/internal/rates/currencies', async (request, reply) => {
        if (!serviceTokenOk(request)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: request.id } });
        }
        const rows = await prisma.currency.findMany({
          where: { tenantId },
          orderBy: [{ isBase: 'desc' }, { code: 'asc' }],
        });
        return reply.send({ success: true, data: rows });
      });

      r.get('/internal/rates/exchange-rates', async (request, reply) => {
        if (!serviceTokenOk(request)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: request.id } });
        }
        const tenantId = tenantIdFromRequest(request);
        if (!tenantId) {
          return reply.code(400).send({ success: false, error: { code: 'MISSING_X_TENANT_ID', message: 'Missing X-Tenant-Id header', requestId: request.id } });
        }
        const rows = await prisma.exchangeRate.findMany({
          where: { tenantId },
          orderBy: { effectiveFrom: 'desc' },
        });
        return reply.send({ success: true, data: rows });
      });
    },
    // Finance mounts every route under /api/v1; the internal prefix is part of the
    // path above so the mesh calls /api/v1/internal/rates/* like the other
    // internal surfaces.
    { prefix: '/api/v1' }
  );
}
