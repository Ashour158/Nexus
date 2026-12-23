import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { CpqPricingEngine } from '../pricing-engine.js';
import { createRuleTableTaxProvider, type TaxRule } from '../tax-engine.js';

/**
 * Quote arithmetic end to end: products → price rules → discount ordering →
 * tax → total.
 *
 * The pricing engine's own suite proves each rule fires. This suite proves the
 * *order* is right and that the numbers a customer sees agree with each other:
 * tax is charged on the post-discount amount, a volume tier replaces the tier
 * discount instead of stacking with it, and subtotal + tax === total to the cent.
 *
 * Prisma is faked; nothing here touches Postgres.
 */

const TENANT = 'tenant_quote';

interface Seed {
  id: string;
  listPrice: number;
  taxable?: boolean;
  taxCode?: string | null;
  pricingRules?: unknown[];
  priceTiers?: Array<{ minQty: number; maxQty: number | null; unitPrice: number }>;
  cost?: number | null;
}

function product(p: Seed) {
  return {
    id: p.id,
    tenantId: TENANT,
    sku: 'SKU_' + p.id,
    name: 'Product ' + p.id,
    listPrice: new Prisma.Decimal(p.listPrice),
    cost: p.cost === undefined ? null : p.cost === null ? null : new Prisma.Decimal(p.cost),
    billingType: 'ONE_TIME',
    taxable: p.taxable ?? true,
    taxCode: p.taxCode ?? null,
    pricingRules: p.pricingRules ?? [],
    isActive: true,
    priceTiers: (p.priceTiers ?? []).map((t, i) => ({
      id: 'pt_' + p.id + '_' + i,
      productId: p.id,
      minQty: t.minQty,
      maxQty: t.maxQty,
      unitPrice: new Prisma.Decimal(t.unitPrice),
    })),
  };
}

function fakePrisma(seeds: Seed[], account?: { tier: string; country?: string; annualRevenue?: number }) {
  return {
    product: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        seeds.filter((s) => where.id.in.includes(s.id)).map(product)
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        const seed = seeds.find((s) => s.id === where.id);
        return seed ? { cost: seed.cost ?? null } : { cost: null };
      }),
    },
    vendorProduct: { findMany: vi.fn(async () => []) },
    currency: { findFirst: vi.fn(async () => null) },
    account: {
      findFirst: vi.fn(async () =>
        account
          ? {
              id: 'acc_1',
              tenantId: TENANT,
              tier: account.tier,
              country: account.country ?? null,
              annualRevenue: new Prisma.Decimal(account.annualRevenue ?? 0),
            }
          : null
      ),
    },
    promoCode: {
      findMany: vi.fn(async ({ where }: { where: { code: { in: string[] } } }) =>
        [
          {
            code: 'LAUNCH10',
            discountPercent: 10,
            isActive: true,
            validFrom: null,
            validUntil: null,
            maxUses: null,
            uses: 0,
            applicableProductIds: [],
          },
        ].filter((p) => where.code.in.includes(p.code))
      ),
    },
    // No tax rows configured.
    taxRate: { findFirst: vi.fn(async () => null) },
    taxZone: { findFirst: vi.fn(async () => null) },
  };
}

const EG_RULES: TaxRule[] = [
  { jurisdiction: 'EG', productTaxClass: 'STANDARD', rate: 14, name: 'VAT' },
  { jurisdiction: 'EG', productTaxClass: 'REDUCED', rate: 5, name: 'VAT' },
];

function engine(seeds: Seed[], account?: Parameters<typeof fakePrisma>[1], opts: { tax?: boolean } = {}) {
  const prisma = fakePrisma(seeds, account);
  return new CpqPricingEngine(prisma as never, {
    taxProvider: opts.tax === false ? undefined : createRuleTableTaxProvider(EG_RULES),
  });
}

describe('discount ordering', () => {
  it('charges tax on the discounted amount, not on list price', async () => {
    const e = engine([{ id: 'p1', listPrice: 1000 }], { tier: 'SMB' });
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1 }],
      jurisdiction: 'EG',
    });
    // SMB tier = 5% off 1000 → 950 net, 14% VAT = 133.00
    expect(result.items[0]?.unitPrice).toBe(950);
    expect(result.subtotal).toBe(950);
    expect(result.items[0]?.taxAmount).toBe(133);
    expect(result.taxTotal).toBe(133);
    expect(result.total).toBe(1083);
  });

  it('applies a volume tier as a replacement, never stacked on the tier discount', async () => {
    const e = engine(
      [
        {
          id: 'p1',
          listPrice: 1000,
          priceTiers: [{ minQty: 10, maxQty: null, unitPrice: 800 }],
        },
      ],
      { tier: 'ENTERPRISE' } // 15% tier discount would be 850 — the tier is deeper
    );
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 10 }],
      jurisdiction: 'EG',
    });
    expect(result.items[0]?.unitPrice).toBe(800);
    expect(result.items[0]?.discountPercent).toBe(20);
    // Stacking 15% + 20% would have produced 650.00 — a 150/unit giveaway.
    expect(result.items[0]?.unitPrice).not.toBe(650);
  });

  it('keeps the tier discount when it beats the volume tier', async () => {
    const e = engine(
      [
        {
          id: 'p1',
          listPrice: 1000,
          priceTiers: [{ minQty: 2, maxQty: null, unitPrice: 980 }],
        },
      ],
      { tier: 'STRATEGIC' } // 25% off is deeper than the 2% volume tier
    );
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 2 }],
      jurisdiction: 'EG',
    });
    expect(result.items[0]?.unitPrice).toBe(750);
  });

  it('adds bundle and promo discounts on top of the tier discount', async () => {
    const e = engine(
      [
        {
          id: 'p1',
          listPrice: 1000,
          pricingRules: [{ type: 'BUNDLE', discountPercent: 5, requiredProducts: ['p2'] }],
        },
        { id: 'p2', listPrice: 100 },
      ],
      { tier: 'MID_MARKET' } // 10%
    );
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [
        { productId: 'p1', quantity: 1 },
        { productId: 'p2', quantity: 1 },
      ],
      appliedPromos: ['LAUNCH10'],
      jurisdiction: 'EG',
    });
    // 10% tier + 5% bundle + 10% promo = 25% off 1000 → 750
    expect(result.items[0]?.unitPrice).toBe(750);
    expect(result.items[0]?.discountPercent).toBe(25);
  });

  it('lets a deeper competitive price replace the stack instead of adding to it', async () => {
    const e = engine([{ id: 'p1', listPrice: 1000 }], { tier: 'SMB' });
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1, competitiveOverridePrice: 700 }],
      jurisdiction: 'EG',
    });
    expect(result.items[0]?.unitPrice).toBe(700);
    expect(result.items[0]?.discountPercent).toBe(30);
  });

  it('clamps at the floor price and warns, then lets an approved override go below it', async () => {
    const seeds: Seed[] = [
      {
        id: 'p1',
        listPrice: 1000,
        pricingRules: [{ type: 'FLOOR', floors: { DEFAULT: 800 } }],
      },
    ];
    const floored = await engine(seeds, { tier: 'STRATEGIC' }).calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1 }],
      jurisdiction: 'EG',
    });
    // 25% strategic tier → 750, below the 800 floor → clamped up to 800.
    expect(floored.items[0]?.unitPrice).toBe(800);
    expect(floored.floorPriceWarnings).toHaveLength(1);
    expect(floored.approvalRequired).toBe(false);

    const overridden = await engine(seeds, { tier: 'STRATEGIC' }).calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1, manualOverridePrice: 600 }],
      jurisdiction: 'EG',
    });
    expect(overridden.items[0]?.unitPrice).toBe(600);
    expect(overridden.approvalRequired).toBe(true);
    expect(overridden.approvalReasons.join(' ')).toContain('Non-standard price override');
  });

  it('applies the early-payment discount after the floor and re-clamps to it', async () => {
    const e = engine(
      [
        {
          id: 'p1',
          listPrice: 1000,
          pricingRules: [{ type: 'FLOOR', floors: { DEFAULT: 800 } }],
        },
      ],
      { tier: 'STRATEGIC' }
    );
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1 }],
      paymentTerms: 'PREPAID',
      jurisdiction: 'EG',
    });
    // 25% tier → 750, floored to 800, then 2% early-payment → 784, re-clamped to 800.
    expect(result.items[0]?.unitPrice).toBe(800);
    expect(result.floorPriceWarnings.join(' ')).toContain('re-floored');
  });
});

describe('tax and totals agree with each other', () => {
  it('reports a 2dp subtotal, tax and total that add up', async () => {
    const e = engine([{ id: 'p1', listPrice: 33.33 }], { tier: 'SMB' });
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 3 }],
      jurisdiction: 'EG',
    });
    // 33.33 × 3 = 99.99, 5% tier → 94.9905 net → 94.99; VAT 14% → 13.2986 → 13.30
    expect(result.subtotal).toBe(94.99);
    expect(result.taxTotal).toBe(13.3);
    expect(result.total).toBe(108.29);
    expect(Number((result.subtotal + result.taxTotal).toFixed(2))).toBe(result.total);
    expect(String(result.taxTotal)).not.toMatch(/\.\d{3,}/);
  });

  it('taxes an exempt product at zero inside a taxable quote', async () => {
    const e = engine(
      [
        { id: 'p1', listPrice: 100 },
        { id: 'p2', listPrice: 100, taxable: false },
      ],
      { tier: 'SMB' }
    );
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [
        { productId: 'p1', quantity: 1 },
        { productId: 'p2', quantity: 1 },
      ],
      jurisdiction: 'EG',
    });
    expect(result.items[0]?.taxAmount).toBeCloseTo(13.3, 2);
    expect(result.items[1]?.taxAmount).toBe(0);
    expect(result.items[1]?.taxPercent).toBe(0);
  });

  it('taxes per product tax class from the jurisdiction rule table', async () => {
    const e = engine(
      [
        { id: 'p1', listPrice: 100, taxCode: 'STANDARD' },
        { id: 'p2', listPrice: 100, taxCode: 'REDUCED' },
      ],
      { tier: 'SMB' }
    );
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [
        { productId: 'p1', quantity: 1 },
        { productId: 'p2', quantity: 1 },
      ],
      jurisdiction: 'EG',
    });
    expect(result.items[0]?.taxPercent).toBe(14);
    expect(result.items[1]?.taxPercent).toBe(5);
    expect(result.taxJurisdiction).toBe('EG');
    expect(result.taxMode).toBe('EXCLUSIVE');
  });

  it('takes the jurisdiction from the account country when the request omits it', async () => {
    const e = engine([{ id: 'p1', listPrice: 100 }], { tier: 'SMB', country: 'EG' });
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1 }],
    });
    expect(result.taxJurisdiction).toBe('EG');
    expect(result.items[0]?.taxAmount).toBeCloseTo(13.3, 2);
  });

  it('backs tax out of the price in tax-inclusive mode', async () => {
    const e = engine([{ id: 'p1', listPrice: 114 }], { tier: 'STRATEGIC' });
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1 }],
      jurisdiction: 'EG',
      taxMode: 'INCLUSIVE',
    });
    // 25% tier off 114 → 85.50 gross, of which 14/114 is tax → 10.50
    expect(result.subtotal).toBe(75);
    expect(result.taxTotal).toBe(10.5);
    expect(result.total).toBe(85.5);
  });

  it('does not invent a tax when no provider is configured', async () => {
    const prisma = fakePrisma([{ id: 'p1', listPrice: 100 }], { tier: 'SMB' });
    const e = new CpqPricingEngine(prisma as never);
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 1 }],
    });
    expect(result.taxWarnings?.[0]).toMatch(/No applicable tax/);
    expect(result.subtotal).toBe(95);
    expect(result.taxTotal).toBe(0);
    expect(result.total).toBe(95);
  });

  it('uses list price for a new CRM customer and applies the Kuwait rate only to Kuwait', async () => {
    const prisma = fakePrisma([{id:'p1',listPrice:100}]);
    const req = {tenantId:TENANT,accountId:'acc_1',currency:'USD',items:[{productId:'p1',quantity:10}]};
    const e = new CpqPricingEngine(prisma as never);
    expect((await e.calculate(req)).total).toBe(1000);
    Object.assign(prisma.account,{ findFirst: async () => ({country:'KW',tier:'SMB'}) });
    Object.assign(prisma.taxZone,{ findFirst: async () => ({rates:[{rate:0.05}]}) });
    expect((await e.calculate(req)).taxTotal).toBe(47.5);
    Object.assign(prisma.product,{ findMany: async () => [{id:'p1',name:'Foreign',currency:'EGP'}] });
    await expect(e.calculate(req)).rejects.toThrow('priced in EGP');
  });

  it.each([['Saudi Arabia', 'SA', 150], [' Saudi Arabia ', 'SA', 150], ['sa', 'SA', 150], ['United States', 'US', 0]] as const)(
    'matches the account billing country %s to its configured zone', async (country, code, tax) => {
      const prisma = fakePrisma([{ id: 'p1', listPrice: 1000 }]);
      Object.assign(prisma.account, { findFirst: async () => ({ country }) });
      Object.assign(prisma.taxZone, { findFirst: async ({ where }: { where: { country: { equals: string } } }) =>
        where.country.equals === 'SA' ? { rates: [{ rate: 0.15 }] } : null });
      const pricing = await new CpqPricingEngine(prisma as never).calculate({
        tenantId: TENANT, accountId: 'acc_1', currency: 'USD', items: [{ productId: 'p1', quantity: 1 }],
      });
      expect(pricing.taxJurisdiction).toBe(code);
      expect(pricing.taxTotal).toBe(tax);
      expect(pricing.total).toBe(1000 + tax);
    });

  it('adds free BOGO units without taxing them', async () => {
    const e = engine(
      [{ id: 'p1', listPrice: 100, pricingRules: [{ type: 'BOGO' }] }],
      { tier: 'SMB' }
    );
    const result = await e.calculate({
      tenantId: TENANT,
      accountId: 'acc_1',
      currency: 'EGP',
      items: [{ productId: 'p1', quantity: 4 }],
      jurisdiction: 'EG',
    });
    const free = result.items.filter((i) => i.unitPrice === 0);
    expect(free.length).toBeGreaterThan(0);
    expect(free.every((i) => i.taxAmount === 0)).toBe(true);
    expect(result.subtotal).toBe(380);
  });
});
