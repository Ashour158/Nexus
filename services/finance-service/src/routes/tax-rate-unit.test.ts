/**
 * One tax rate, travelling the whole way: the settings form's value -> POST /tax-rates
 * -> the stored row -> the pricing engine -> the tax on a quote.
 *
 * Why one test and not three: each piece was individually fine. The form wrote percent
 * (it defaulted to 15), the route stored whatever number it was sent, and the engine
 * read the column as a fraction and multiplied by 100, so the first tenant to configure
 * VAT through the only UI taxed every quote at 1500%. The unit only goes wrong between
 * the pieces, so the assertion has to span them.
 *
 * Prisma is a fake that stores what the route writes and hands the same row to the
 * engine; nothing here touches Postgres.
 */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import { CpqPricingEngine } from '../cpq/pricing-engine.js';
import { registerTaxRoutes } from './tax.routes.js';
// The settings page's own conversion helper, from the web app (outside src; see the
// note in tsconfig.build.json on why the typecheck config has no rootDir).
import { DEFAULT_RATE_PERCENT, taxRatePayload } from '../../../../apps/web/src/lib/tax-rate.js';

const TENANT = 'tenant_tax_unit';
const ZONE = 'ckzone00000000000000000001';

async function appWithStore() {
  const rows: any[] = [];
  const prisma: any = {
    $transaction: async (fn: any) => fn(prisma),
    taxZone: { findFirst: async () => ({ id: ZONE, country: 'SA' }) },
    taxRate: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: 'ckrate00000000000000000001', ...data };
        rows.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data)),
      findFirst: vi.fn(async ({ where }: any) => rows.find((r) => r.tenantId === where.tenantId && (where.id ? r.id === where.id : r.isDefault && r.isActive)) ?? null),
    },
  };
  const app = Fastify();
  app.addHook('onRequest', async (req) => {
    (req as any).user = { tenantId: TENANT, permissions: ['*'] };
  });
  await registerTaxRoutes(app, prisma);
  await app.ready();
  return { app, prisma, rows };
}

function engineOver(prisma: any) {
  const engPrisma = {
    product: {
      findMany: vi.fn(async () => [
        {
          id: 'p1', tenantId: TENANT, sku: 'SKU', name: 'P', listPrice: new Prisma.Decimal(1000), cost: null,
          billingType: 'ONE_TIME', taxable: true, taxCode: null, pricingRules: [], isActive: true, priceTiers: [],
        },
      ]),
      findFirst: vi.fn(async () => ({ cost: null })),
    },
    vendorProduct: { findMany: vi.fn(async () => []) },
    currency: { findFirst: vi.fn(async () => null) },
    account: { findFirst: vi.fn(async () => ({ country: 'SA' })) },
    promoCode: { findMany: vi.fn(async () => []) },
    taxRate: prisma.taxRate,
    taxZone: { findFirst: vi.fn(async ({ where }) => where.country.equals === 'SA'
      ? { rates: [await prisma.taxRate.findFirst({ where: { tenantId: TENANT } })] } : null) },
  };
  return new CpqPricingEngine(engPrisma as never);
}

describe('a tax rate entered on the settings page', () => {
  it('refuses a missing VAT country', async () => {
    const { app } = await appWithStore();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/v1/tax-zones', payload: { name: 'Unscoped' } });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.body).toMatch(/country/);
    } finally { await app.close(); }
  });

  it('taxes a quote at 15%, not 1500%', async () => {
    const { app, prisma, rows } = await appWithStore();
    // The form's own starting value, converted by the same helper the page posts with.
    const form = { zoneId: ZONE, name: 'Standard VAT', code: 'VAT_STANDARD', rate: DEFAULT_RATE_PERCENT };
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tax-rates',
      payload: { ...taxRatePayload(form), isDefault: true },
    });
    expect(res.statusCode).toBe(201);
    expect(rows).toHaveLength(1);

    const quote = await engineOver(prisma).calculate({
      tenantId: TENANT,
      currency: 'SAR',
      items: [{ productId: 'p1', quantity: 1 }],
    } as never);

    const effectivePercent = (quote.taxTotal / quote.subtotal) * 100;
    expect(
      quote.taxTotal,
      `stored rate ${rows[0].rate} charged ${effectivePercent}% tax on a ${quote.subtotal} quote (taxTotal ${quote.taxTotal}); 15 entered must be 15%, and 1500% means percent was stored where the engine reads a fraction`
    ).toBe(Number((quote.subtotal * 0.15).toFixed(2)));
    await app.close();
  });

  it('refuses a rate sent as a percent, and says it is a fraction', async () => {
    const { app, rows } = await appWithStore();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tax-rates',
      payload: { zoneId: ZONE, name: 'VAT', code: 'VAT', rate: 15 },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.body).toMatch(/fraction/i);
    expect(res.body).toMatch(/0\.15/);
    expect(rows).toHaveLength(0);
    await app.close();
  });

  it('accepts 0 (zero-rated) and 1, refuses above 1 on PATCH too', async () => {
    const { app, rows } = await appWithStore();
    for (const ok of [0, 0.15, 1]) {
      const r = await app.inject({ method: 'POST', url: '/api/v1/tax-rates', payload: { zoneId: ZONE, name: 'n', code: 'c', rate: ok } });
      expect(r.statusCode, `rate ${ok}`).toBe(201);
    }
    const patch = await app.inject({ method: 'PATCH', url: `/api/v1/tax-rates/${rows[0].id}`, payload: { rate: 15 } });
    expect(patch.statusCode).toBeGreaterThanOrEqual(400);
    expect(patch.body).toMatch(/fraction/i);
    await app.close();
  });
});
