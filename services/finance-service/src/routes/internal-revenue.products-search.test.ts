import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerInternalRevenueRoutes } from './internal-revenue.routes.js';

/**
 * GET /internal/revenue/products?search=  (this service mounts its internal
 * revenue routes without the /api/v1 prefix - see registerInternalRevenueRoutes)
 *
 * chatbot-service searches the price list through this route. It used to have no
 * search parameter at all, so the caller got the first page of every product and
 * matched nothing against it - a call that succeeds and renders as "no products
 * found" instead of an error. This is the silent-empty failure shape, not a
 * cosmetic gap, so the test asserts the filter reaches the query and that a
 * non-matching product is not returned.
 */

const TENANT = 'tenant-alpha';
const SERVICE_TOKEN = 'mesh-secret-for-tests';
process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
const PRODUCTS = [
  { id: 'prod-1', tenantId: TENANT, sku: 'WID-1', name: 'Widget', isActive: true, currency: 'USD', listPrice: '10.00' },
  { id: 'prod-2', tenantId: TENANT, sku: 'GAD-1', name: 'Gadget', isActive: true, currency: 'USD', listPrice: '20.00' },
];

function makePrisma() {
  const findMany = vi.fn(async (args: { where: Record<string, unknown>; take?: number }) => {
    const where = args.where as {
      tenantId: string;
      OR?: Array<Record<string, { contains?: string }>>;
    };
    const term = where.OR?.[0]?.name?.contains?.toLowerCase();
    return PRODUCTS.filter(
      (p) =>
        p.tenantId === where.tenantId &&
        (term === undefined || p.name.toLowerCase().includes(term) || p.sku.toLowerCase().includes(term))
    ).slice(0, args.take ?? 50);
  });
  return { product: { findMany } };
}

async function buildApp() {
  const app = Fastify();
  const prisma = makePrisma();
  await registerInternalRevenueRoutes(app, prisma as never, { publish: async () => undefined } as never);
  await app.ready();
  return { app, prisma };
}

const headers = { 'x-tenant-id': TENANT, 'x-service-token': SERVICE_TOKEN };

describe('GET /internal/revenue/products', () => {
  it('filters by the search term instead of returning the first page', async () => {
    const { app, prisma } = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/internal/revenue/products?search=widget',
      headers,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ name: string }> };
    expect(body.data.map((p) => p.name)).toEqual(['Widget']);
    // The filter must be in the query, not applied after a page was fetched.
    const where = prisma.product.findMany.mock.calls[0][0].where as {
      OR?: Array<Record<string, { contains?: string }>>;
    };
    expect(where.OR?.[0]?.name?.contains).toBe('widget');
  });

  it('still returns the whole page when no search term is given', async () => {
    const { app } = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/internal/revenue/products',
      headers,
    });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { data: unknown[] }).data).toHaveLength(2);
  });
});
