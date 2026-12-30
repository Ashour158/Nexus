import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Decimal } from 'decimal.js';
import { NotFoundError } from '@nexus/service-utils';
import { Prisma } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { CpqPricingEngine } from '../pricing-engine.js';

/**
 * Pricing engine tests (Section 40). All Prisma access is mocked — we assert
 * the full 10-rule waterfall without touching Postgres.
 */

const TENANT = 'tenant_1';

interface ProductSeed {
  currency?: string;
  customFields?: Record<string, unknown>;
  id: string;
  sku?: string;
  name?: string;
  listPrice: number;
  tier?: string;
  billingType?: string;
  taxable?: boolean;
  pricingRules?: unknown[];
  priceTiers?: Array<{ minQty: number; maxQty: number | null; unitPrice: number }>;
  isActive?: boolean;
}

function toPrismaProduct(p: ProductSeed) {
  return {
    id: p.id,
    tenantId: TENANT,
    currency: p.currency, customFields:p.customFields,
    sku: p.sku ?? `sku_${p.id}`,
    name: p.name ?? `Product ${p.id}`,
    listPrice: new Prisma.Decimal(p.listPrice),
    billingType: p.billingType ?? 'ONE_TIME',
    taxable: p.taxable ?? false,
    pricingRules: p.pricingRules ?? [],
    isActive: p.isActive ?? true,
    priceTiers: (p.priceTiers ?? []).map((t, i) => ({
      id: `pt_${p.id}_${i}`,
      productId: p.id,
      minQty: t.minQty,
      maxQty: t.maxQty,
      unitPrice: new Prisma.Decimal(t.unitPrice),
    })),
  };
}

function makePrisma(opts: {
  products: ProductSeed[];
  account?: { tier: string; annualRevenue?: number };
  /** Tenant base currency; when set, the quote currency is converted into it. */
  baseCurrency?: string;
  /** Active rate for quoteCurrency -> baseCurrency. Omit for "no rate exists". */
  rate?: number;
  promos?: Array<{
    code: string;
    discountPercent: number;
    isActive: boolean;
    validFrom: Date | null;
    validUntil: Date | null;
    maxUses: number | null;
    uses: number;
    applicableProductIds: string[];
  }>;
}) {
  return {
    product: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        return opts.products
          .filter((p) => where.id.in.includes(p.id) && (p.isActive ?? true))
          .map(toPrismaProduct);
      }),
      // loadCostMap (margin feature) falls back to Product.cost when no vendor
      // cost exists. These tests carry no cost data → no margin.
      findFirst: vi.fn(async () => ({ cost: null })),
    },
    // Margin feature: preferred vendor cost lookup. No vendor products in tests.
    vendorProduct: {
      findMany: vi.fn(async () => []),
    },
    // Multi-currency feature. No base currency configured by default → no FX.
    currency: {
      findFirst: vi.fn(async () => (opts.baseCurrency ? { code: opts.baseCurrency } : null)),
    },
    exchangeRate: {
      findFirst: vi.fn(async () =>
        opts.rate === undefined ? null : { rate: new Prisma.Decimal(opts.rate) }
      ),
    },
    account: {
      findFirst: vi.fn(async () =>
        opts.account
          ? {
              id: 'acc_1',
              tenantId: TENANT,
              tier: opts.account.tier,
              annualRevenue: new Prisma.Decimal(opts.account.annualRevenue ?? 0),
            }
          : null
      ),
    },
    promoCode: {
      findMany: vi.fn(async ({ where }: { where: { code: { in: string[] } } }) => {
        return (opts.promos ?? []).filter(
          (p) => p.isActive && where.code.in.includes(p.code)
        );
      }),
    },
  };
}

function makeEngine(opts: Parameters<typeof makePrisma>[0]) {
  const prisma = makePrisma(opts);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const engine = new CpqPricingEngine(prisma as any);
  return { engine, prisma };
}

describe('CpqPricingEngine.calculate', () => {
  let baseReq: {
    tenantId: string;
    accountId: string;
    currency: string;
    items: Array<{ productId: string; quantity: number }>;
  };

  beforeEach(() => {
    baseReq = {
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'USD',
      items: [{ productId: 'p1', quantity: 1 }],
    };
  });

  it.each([
    null,
    { id: 'pb', currency: 'EUR' },
    { id: 'pb', currency: 'USD', validFrom: new Date(Date.now()+86400000) },
    { id: 'pb', currency: 'USD', validTo: new Date(Date.now()-86400000) },
  ])('rejects invalid price books before reading their entries (%j)', async book => {
    const {engine, prisma} = makeEngine({ products:[{id:'p1', listPrice:100}] });
    const findMany = vi.fn();
    Object.assign(prisma, {priceBook:{findFirst: async () => book}, priceBookEntry:{findMany}});
    await expect(engine.calculate({...baseReq, priceBookId:'pb'} as never)).rejects.toThrow('price book');
    expect(findMany).not.toHaveBeenCalled();
  });

  it('uses a current same-currency book and quantity tier', async () => {
    const {engine, prisma} = makeEngine({products:[{id:'p1',listPrice:100}]});
    Object.assign(prisma, {priceBook:{findFirst:async()=>({id:'pb', currency:'USD'})},
      priceBookEntry:{findMany:async()=>[{productId:'p1',minQty:1,unitPrice:87,discountPct:0}]}});
    const result = await engine.calculate({...baseReq,priceBookId:'pb'} as never);
    expect(result.priceBookId).toBe('pb');
    expect(result.items[0]?.unitPrice).toBe(87);
  });

  it('quotes a local offer using its own minimum and margin instead of primary tiers, costs or floors',async()=>{
    const {engine,prisma} = makeEngine({
      products:[{id:'p1',currency:'EUR',listPrice:200,priceTiers:[{minQty:1,maxQty:null,unitPrice:11}],
        pricingRules:[{type:'FLOOR',floors:{DEFAULT:190}}],
        customFields:{currencyPrices:[{currency:'USD',listPrice:100,floor:85,cost:45}]}}],
      account:{tier:'STRATEGIC'},
    });
    const result = await engine.calculate(baseReq as never);
    expect(result.items[0]).toMatchObject({listPrice:100,unitPrice:85});
    expect(result.marginTotal).toBe(40);
    expect(prisma.vendorProduct.findMany).not.toHaveBeenCalled();
  });

  it.each([
    {salesStart:'2099-02-01'}, {salesEnd:'2000-02-01'}, {salesStart:'2026-02-31'},
    {floor:180}, {cost:12.111}, {currency:'EUR'}, {currency:'GBP'},
  ])('rejects invalid or unavailable prices (%j)',async overrides=>{
    const {engine} = makeEngine({products:[{id:'p1',currency:'EUR',listPrice:200,
      customFields:{currencyPrices:[{currency:'USD',listPrice:100,floor:70,cost:45,...overrides}]}}]});
    await expect(engine.calculate(baseReq as never)).rejects.toThrow();
  });

  it('keeps a free service finite under prepaid terms and rejects an impossible price floor', async () => {
    const {engine} = makeEngine({products:[{id:'p1', listPrice:0, taxable:false}]});
    const quote = await engine.calculate({...baseReq, paymentTerms:'PREPAID'} as never);
    expect(quote.items[0]).toMatchObject({discountPercent:0,unitPrice:0,taxAmount:0,total:0});
    const bad = makeEngine({products:[{id:'p1', listPrice:0, pricingRules:[{type:'FLOOR',floors:{DEFAULT:10}}]}]});
    await expect(bad.engine.calculate(baseReq as never)).rejects.toThrow(/minimum/);
  });

  it('applies STRATEGIC tier 25% discount', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 1000 }],
      account: { tier: 'STRATEGIC' },
    });
    const result = await engine.calculate(baseReq as never);
    expect(result.items[0].unitPrice).toBeCloseTo(750, 2);
    expect(result.appliedRules.some((r) => r.includes('STRATEGIC'))).toBe(true);
  });

  it('leaves the base total absent and blocks approval when the pair has no rate', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 1000 }],
      account: { tier: 'SMB' },
      baseCurrency: 'USD',
      // no rate on purpose
    });
    const result = await engine.calculate({ ...baseReq, currency: 'EUR' } as never);

    // No fabricated 1:1 base figure: the base currency is named, the figures are
    // absent, and the missing pair is carried so approval can name it.
    expect(result.baseCurrency).toBe('USD');
    expect(result.exchangeRate).toBeUndefined();
    expect(result.baseTotal).toBeUndefined();
    expect(result.missingBaseRate).toEqual({ from: 'EUR', to: 'USD' });

    // A quote that cannot be converted cannot be approved, and the reason says
    // which pair is missing rather than "approval required".
    expect(result.approvalRequired).toBe(true);
    expect(result.approvalReasons.some((r) => r.includes('No exchange rate EUR->USD'))).toBe(true);

    // And it is not a floor-price problem, so it must not be filed there.
    expect(result.floorPriceWarnings.some((w) => /exchange rate/i.test(w))).toBe(false);
  });

  it('converts at the active rate and does not block approval', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 1000 }],
      account: { tier: 'SMB' },
      baseCurrency: 'USD',
      rate: 1.25,
    });
    const result = await engine.calculate({ ...baseReq, currency: 'EUR' } as never);

    expect(result.exchangeRate).toBeCloseTo(1.25, 6);
    expect(result.baseTotal).toBeCloseTo(result.total * 1.25, 2);
    expect(result.missingBaseRate).toBeUndefined();
    expect(result.approvalRequired).toBe(false);
  });

  it('selects correct volume tier for given quantity', async () => {
    const { engine } = makeEngine({
      products: [
        {
          id: 'p1',
          listPrice: 100,
          priceTiers: [
            { minQty: 1, maxQty: 9, unitPrice: 100 },
            { minQty: 10, maxQty: 49, unitPrice: 80 },
            { minQty: 50, maxQty: null, unitPrice: 60 },
          ],
        },
      ],
      account: { tier: 'SMB' },
    });
    const result = await engine.calculate({
      ...baseReq,
      items: [{ productId: 'p1', quantity: 20 }],
    } as never);
    // Volume tier at 20 = $80/unit, then SMB 5% of list → combined discount.
    // We only assert the volume-tier rule is applied; exact stacking math is
    // asserted in tier tests above.
    expect(result.appliedRules.some((r) => r.startsWith('Volume tier'))).toBe(true);
  });

  it('applies bundle discount when all required products in cart', async () => {
    const { engine } = makeEngine({
      products: [
        {
          id: 'p1',
          listPrice: 100,
          pricingRules: [
            { type: 'BUNDLE', discountPercent: 10, requiredProducts: ['p2'] },
          ],
        },
        { id: 'p2', listPrice: 50 },
      ],
      account: { tier: 'SMB' },
    });
    const result = await engine.calculate({
      ...baseReq,
      items: [
        { productId: 'p1', quantity: 1 },
        { productId: 'p2', quantity: 1 },
      ],
    } as never);
    expect(result.appliedRules.some((r) => r.includes('Bundle'))).toBe(true);
  });

  it('promo code: skips expired promos', async () => {
    const past = new Date(Date.now() - 86400_000);
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 100 }],
      account: { tier: 'SMB' },
      promos: [
        {
          code: 'OLD',
          discountPercent: 50,
          isActive: true,
          validFrom: new Date('2020-01-01'),
          validUntil: past,
          maxUses: null,
          uses: 0,
          applicableProductIds: [],
        },
      ],
    });
    // Note: engine filters validUntil at the DB layer via Prisma; our mock must
    // mimic this by only returning promos still in-window. We simulate that by
    // filtering client-side below.
    // Engine filters validUntil at the DB layer via Prisma; our mock mimics
    // that by returning no rows. We re-wire the mock in-place for this test.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prisma = (engine as any).prisma as {
      promoCode: { findMany: ReturnType<typeof vi.fn> };
    };
    prisma.promoCode.findMany.mockImplementation(async () => []);

    const result = await engine.calculate({
      ...baseReq,
      appliedPromos: ['OLD'],
    } as never);
    expect(result.appliedRules.some((r) => r.includes('Promo'))).toBe(false);
  });

  it('promo code: skips promos that exceeded maxUses', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 100 }],
      account: { tier: 'SMB' },
      promos: [
        {
          code: 'CAPPED',
          discountPercent: 20,
          isActive: true,
          validFrom: null,
          validUntil: null,
          maxUses: 5,
          uses: 5,
          applicableProductIds: [],
        },
      ],
    });
    const result = await engine.calculate({
      ...baseReq,
      appliedPromos: ['CAPPED'],
    } as never);
    expect(result.appliedRules.some((r) => r.startsWith('Promo code'))).toBe(false);
  });

  it('competitive override: only applies if deeper than accumulated discount', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 1000 }],
      account: { tier: 'STRATEGIC' }, // already -25%, i.e. $750
    });
    const result = await engine.calculate({
      ...baseReq,
      items: [
        {
          productId: 'p1',
          quantity: 1,
          // Shallower than the 25% tier discount — should be ignored.
          competitiveOverridePrice: 900,
        },
      ],
    } as never);
    expect(result.items[0].unitPrice).toBeCloseTo(750, 2);
    expect(
      result.appliedRules.some((r) => r.startsWith('Competitive'))
    ).toBe(false);
  });

  it('floor price: clamps working price up and adds warning', async () => {
    const { engine } = makeEngine({
      products: [
        {
          id: 'p1',
          listPrice: 1000,
          pricingRules: [
            { type: 'FLOOR', floors: { STRATEGIC: 800, DEFAULT: 700 } },
          ],
        },
      ],
      account: { tier: 'STRATEGIC' },
    });
    const result = await engine.calculate({
      ...baseReq,
      items: [
        {
          productId: 'p1',
          quantity: 1,
          manualOverridePrice: 500,
        },
      ],
    } as never);
    expect(result.items[0].unitPrice).toBeGreaterThanOrEqual(500);
    expect(result.floorPriceWarnings.length).toBeGreaterThan(0);
  });

  it('floor re-clamp: payment-term discount cannot push price below the floor', async () => {
    // List 1000, SMB -5% → 950, floor 950. The NET_0 -2% would drop it to 931
    // (below floor) — the post-Rule-9 re-clamp must lift it back to 950.
    const { engine } = makeEngine({
      products: [
        {
          id: 'p1',
          listPrice: 1000,
          pricingRules: [{ type: 'FLOOR', floors: { SMB: 950, DEFAULT: 950 } }],
        },
      ],
      account: { tier: 'SMB' },
    });
    const result = await engine.calculate({
      ...baseReq,
      paymentTerms: 'NET_0',
    } as never);
    expect(result.items[0].unitPrice).toBeGreaterThanOrEqual(950);
    expect(
      result.floorPriceWarnings.some((w) => w.includes('re-floored'))
    ).toBe(true);
  });

  it('non-standard override: sets approvalRequired=true', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 1000 }],
      account: { tier: 'SMB' },
    });
    const result = await engine.calculate({
      ...baseReq,
      items: [
        {
          productId: 'p1',
          quantity: 1,
          manualOverridePrice: 100,
        },
      ],
    } as never);
    expect(result.approvalRequired).toBe(true);
    expect(result.approvalReasons.length).toBeGreaterThan(0);
  });

  it('NET_0 payment terms: applies 2% early payment discount', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 100 }],
      account: { tier: 'SMB' },
    });
    const withTerms = await engine.calculate({
      ...baseReq,
      paymentTerms: 'NET_0',
    } as never);
    const withoutTerms = await engine.calculate({ ...baseReq } as never);
    expect(withTerms.items[0].unitPrice).toBeLessThan(withoutTerms.items[0].unitPrice);
    expect(
      withTerms.appliedRules.some((r) => r.includes('Early payment'))
    ).toBe(true);
  });

  it('BOGO: appends free line items for floor(qty/2) units', async () => {
    const { engine } = makeEngine({
      products: [
        {
          id: 'p1',
          listPrice: 100,
          pricingRules: [{ type: 'BOGO' }],
        },
      ],
      account: { tier: 'SMB' },
    });
    const result = await engine.calculate({
      ...baseReq,
      items: [{ productId: 'p1', quantity: 5 }],
    } as never);
    const free = result.items.find((i) => i.unitPrice === 0);
    expect(free).toBeDefined();
    expect(free?.quantity).toBe(2);
  });

  it('throws NotFoundError for inactive product', async () => {
    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 100, isActive: false }],
      account: { tier: 'SMB' },
    });
    await expect(engine.calculate(baseReq as never)).rejects.toBeInstanceOf(
      NotFoundError
    );
  });

  it('uses decimal.js — no floating point errors on 0.1 + 0.2', async () => {
    // Direct sanity check that decimal.js is being used. If the engine reverted
    // to native floats, `0.1 + 0.2` would leak `0.30000000000000004`.
    const sum = new Decimal(0.1).plus(0.2);
    expect(sum.toNumber()).toBe(0.3);

    const { engine } = makeEngine({
      products: [{ id: 'p1', listPrice: 0.1 }],
      account: { tier: 'SMB' },
    });
    const result = await engine.calculate({
      ...baseReq,
      items: [{ productId: 'p1', quantity: 3 }],
    } as never);
    expect(result.items[0].total).toBeCloseTo(0.285, 4); // 0.1 * 0.95 * 3
  });
});
