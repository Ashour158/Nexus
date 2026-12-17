/**
 * The gateway and finance must agree on where the revenue surface lives.
 *
 * The defect this guards: integration-service's finance-gateway builds seven
 * paths under `/api/v1/internal/revenue/...` while finance mounted the same
 * surface with no prefix. Every one of the seven 404'd at the router, no handler
 * ran, and the gateway's `call()` turned the 404 into null - so lists came back
 * as empty collections, record reads as "not found" for records that exist, and
 * creates as a null body. Nothing logged it.
 *
 * The assertion is deliberately about routing rather than about a string: the
 * real registration function is registered into a real Fastify app, and each
 * path the gateway builds must resolve to a route. A missing service token makes
 * a registered route answer 401; an unregistered path answers 404. That is the
 * difference between the two 404s that hid this.
 */
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerInternalRevenueRoutes } from './internal-revenue.routes.js';

/** The paths services/integration-service/src/services/finance-gateway.ts builds. */
const GATEWAY_PATHS: Array<{ method: 'GET' | 'POST'; url: string }> = [
  { method: 'POST', url: '/api/v1/internal/revenue/quotes/quote_1/send' },
  { method: 'POST', url: '/api/v1/internal/revenue/invoices/inv_1/capture' },
  { method: 'GET', url: '/api/v1/internal/revenue/quotes' },
  { method: 'GET', url: '/api/v1/internal/revenue/quotes/quote_1' },
  { method: 'POST', url: '/api/v1/internal/revenue/quotes' },
  { method: 'GET', url: '/api/v1/internal/revenue/invoices' },
  { method: 'GET', url: '/api/v1/internal/revenue/invoices/inv_1' },
  { method: 'POST', url: '/api/v1/internal/revenue/invoices' },
  { method: 'GET', url: '/api/v1/internal/revenue/products' },
];

function makePrisma() {
  return new Proxy(
    {},
    {
      get: () => new Proxy({}, { get: () => vi.fn(async () => null) }),
    }
  );
}

async function buildApp() {
  const app = Fastify({ logger: false });
  await registerInternalRevenueRoutes(
    app as never,
    makePrisma() as never,
    { publish: vi.fn(async () => undefined) } as never
  );
  await app.ready();
  return app;
}

describe('finance internal revenue surface is mounted where its callers look', () => {
  it.each(GATEWAY_PATHS)('$method $url resolves to a route', async ({ method, url }) => {
    const app = await buildApp();
    const res = await app.inject({
      method,
      url,
      headers: { 'x-tenant-id': 'tenant_1' },
      payload: method === 'POST' ? {} : undefined,
    });
    // 401 is the service-token gate: the route exists and ran its preHandler.
    // 404 would mean the caller is looking at a mount that is not there.
    expect(res.statusCode).not.toBe(404);
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('the bare unprefixed form no longer answers, which is the negative control', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/internal/revenue/quotes',
      headers: { 'x-tenant-id': 'tenant_1' },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
