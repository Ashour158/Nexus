import { describe, expect, it } from 'vitest';
import {
  computeTaxes,
  createFlatRateTaxProvider,
  createRuleTableTaxProvider,
  validateTaxRules,
  type TaxRule,
} from '../tax-engine.js';

/**
 * Tax engine — the seam that replaced "one flat tenant rate × line total".
 * These tests pin the three things that go wrong on a real invoice: the wrong
 * jurisdiction, a fraction of a cent that never reaches the printed total, and
 * tax-inclusive prices being taxed twice.
 */

const RULES: TaxRule[] = [
  { jurisdiction: 'EG', productTaxClass: 'STANDARD', rate: 14, name: 'VAT' },
  { jurisdiction: 'EG', productTaxClass: 'REDUCED', rate: 5, name: 'VAT' },
  { jurisdiction: 'EG-CAIRO', productTaxClass: 'STANDARD', rate: 15, name: 'VAT (Cairo)' },
  { jurisdiction: 'DE', productTaxClass: 'STANDARD', rate: 19, name: 'USt' },
  { jurisdiction: 'US-CA', productTaxClass: 'STANDARD', rate: 8.25, name: 'CA Sales Tax' },
  { jurisdiction: '*', productTaxClass: 'STANDARD', rate: 0, name: 'No tax' },
];

describe('rule table resolution', () => {
  it('picks the most specific jurisdiction match', async () => {
    const provider = createRuleTableTaxProvider(RULES);
    const result = await provider.compute({
      jurisdiction: 'EG-CAIRO',
      lines: [{ productTaxClass: 'STANDARD', taxable: true, amount: 100 }],
    });
    expect(result.lines[0]?.taxPercent).toBe(15);
    expect(result.lines[0]?.tax).toBe(15);
    expect(result.lines[0]?.taxName).toBe('VAT (Cairo)');
  });

  it('falls back to the country rule when the region has no override', async () => {
    const provider = createRuleTableTaxProvider(RULES);
    const result = await provider.compute({
      jurisdiction: 'EG-ALX',
      lines: [{ productTaxClass: 'STANDARD', taxable: true, amount: 100 }],
    });
    expect(result.lines[0]?.taxPercent).toBe(14);
  });

  it('honours the product tax class, not just the jurisdiction', async () => {
    const provider = createRuleTableTaxProvider(RULES);
    const result = await provider.compute({
      jurisdiction: 'EG',
      lines: [
        { key: 'a', productTaxClass: 'STANDARD', taxable: true, amount: 100 },
        { key: 'b', productTaxClass: 'REDUCED', taxable: true, amount: 100 },
      ],
    });
    expect(result.lines.map((l) => l.taxPercent)).toEqual([14, 5]);
    expect(result.taxTotal).toBe(19);
    expect(result.breakdown).toHaveLength(2);
  });

  it('uses the wildcard rule and never silently taxes at a tenant default', async () => {
    const provider = createRuleTableTaxProvider(RULES);
    const result = await provider.compute({
      jurisdiction: 'JP',
      lines: [{ productTaxClass: 'STANDARD', taxable: true, amount: 100 }],
    });
    expect(result.lines[0]?.taxPercent).toBe(0);
    expect(result.lines[0]?.tax).toBe(0);
  });

  it('warns instead of guessing when no rule matches at all', async () => {
    const provider = createRuleTableTaxProvider([
      { jurisdiction: 'DE', productTaxClass: 'STANDARD', rate: 19, name: 'USt' },
    ]);
    const result = await provider.compute({
      jurisdiction: 'FR',
      lines: [{ productTaxClass: 'STANDARD', taxable: true, amount: 100 }],
    });
    expect(result.taxTotal).toBe(0);
    expect(result.warnings[0]).toContain('No tax rule for jurisdiction FR');
  });

  it('prefers the rule in force at the quote date', async () => {
    const provider = createRuleTableTaxProvider([
      {
        jurisdiction: 'EG',
        productTaxClass: 'STANDARD',
        rate: 10,
        name: 'VAT',
        effectiveFrom: '2020-01-01',
        effectiveTo: '2025-12-31',
      },
      {
        jurisdiction: 'EG',
        productTaxClass: 'STANDARD',
        rate: 14,
        name: 'VAT',
        effectiveFrom: '2026-01-01',
      },
    ]);
    const old = await provider.compute({
      jurisdiction: 'EG',
      at: new Date('2025-06-01T00:00:00Z'),
      lines: [{ taxable: true, amount: 100 }],
    });
    const current = await provider.compute({
      jurisdiction: 'EG',
      at: new Date('2026-06-01T00:00:00Z'),
      lines: [{ taxable: true, amount: 100 }],
    });
    expect(old.lines[0]?.tax).toBe(10);
    expect(current.lines[0]?.tax).toBe(14);
  });

  it('rejects a malformed rule table at construction time', () => {
    expect(() =>
      createRuleTableTaxProvider([
        { jurisdiction: '', productTaxClass: 'STANDARD', rate: 14, name: 'VAT' },
      ])
    ).toThrow(/jurisdiction is required/);
    expect(validateTaxRules([{ jurisdiction: 'EG', productTaxClass: '', rate: 500, name: '' }]))
      .toEqual([
        'rule[0]: productTaxClass is required',
        'rule[0]: rate must be between 0 and 100',
        'rule[0]: name is required',
      ]);
  });
});

describe('rounding and reconciliation', () => {
  it('rounds each line to the currency scale so lines add up to the total', () => {
    const provider = createFlatRateTaxProvider({ rate: 7.5, name: 'VAT' });
    const result = provider.compute({
      jurisdiction: 'XX',
      lines: [
        { taxable: true, amount: 10.01 },
        { taxable: true, amount: 10.01 },
        { taxable: true, amount: 10.01 },
      ],
    });
    // 0.75075 per line → 0.75 each; the naive sum of unrounded tax would be
    // 2.25225 and print as 2.25 while the lines printed 0.75 × 3 = 2.25 only by
    // luck. Pinning the rounded-per-line values keeps the arithmetic stable.
    expect(result.lines.map((l) => l.tax)).toEqual([0.75, 0.75, 0.75]);
    expect(result.taxTotal).toBe(2.25);
    expect(result.subtotal).toBe(30.03);
    expect(result.total).toBe(32.28);
  });

  it('uses half-up rounding at the half-cent, not truncation', () => {
    const provider = createFlatRateTaxProvider({ rate: 50, name: 'VAT' });
    const result = provider.compute({
      jurisdiction: 'XX',
      lines: [{ taxable: true, amount: 0.01 }],
    });
    // 0.005 → 0.01 with half-up. Truncation would print 0.00 and lose the cent.
    expect(result.lines[0]?.tax).toBe(0.01);
    expect(result.total).toBe(0.02);
  });

  it('keeps net + tax === gross exactly for tax-inclusive prices', () => {
    const provider = createFlatRateTaxProvider({ rate: 14, name: 'VAT', mode: 'INCLUSIVE' });
    const result = provider.compute({
      jurisdiction: 'EG',
      mode: 'INCLUSIVE',
      lines: [
        { taxable: true, amount: 114 },
        { taxable: true, amount: 99.99 },
        { taxable: true, amount: 0.07 },
      ],
    });
    for (const line of result.lines) {
      expect(Number((line.net + line.tax).toFixed(2))).toBe(line.gross);
    }
    // 114 inclusive at 14% is exactly 100 net + 14 tax.
    expect(result.lines[0]?.net).toBe(100);
    expect(result.lines[0]?.tax).toBe(14);
    expect(result.lines[0]?.gross).toBe(114);
    expect(result.total).toBe(214.06);
  });

  it('treats an explicitly non-taxable line as zero-rated regardless of rules', () => {
    const provider = createRuleTableTaxProvider(RULES);
    const result = provider.compute({
      jurisdiction: 'EG',
      lines: [{ taxable: false, amount: 250 }],
    });
    expect(result.lines[0]).toMatchObject({ taxPercent: 0, tax: 0, net: 250, gross: 250 });
    expect(result.taxTotal).toBe(0);
    expect(result.total).toBe(250);
  });

  it('sums the breakdown by rate so a mixed quote prints one line per rate', () => {
    const provider = createRuleTableTaxProvider(RULES);
    const result = provider.compute({
      jurisdiction: 'EG',
      lines: [
        { productTaxClass: 'STANDARD', taxable: true, amount: 100 },
        { productTaxClass: 'STANDARD', taxable: true, amount: 50 },
        { productTaxClass: 'REDUCED', taxable: true, amount: 200 },
      ],
    });
    expect(result.breakdown).toEqual([
      { name: 'VAT', rate: 14, amount: 21 },
      { name: 'VAT', rate: 5, amount: 10 },
    ]);
    expect(result.taxTotal).toBe(31);
  });
});

describe('computeTaxes contract', () => {
  it('echoes the caller key so lines can be matched back to products', () => {
    const provider = createFlatRateTaxProvider({ rate: 10, name: 'TAX' });
    const result = provider.compute({
      jurisdiction: 'XX',
      lines: [{ key: 'prod_1', taxable: true, amount: 10 }],
    });
    expect(result.lines[0]?.key).toBe('prod_1');
    expect(result.provider).toBe('flat-rate');
    expect(result.mode).toBe('EXCLUSIVE');
  });

  it('survives an empty line list', () => {
    const result = computeTaxes(
      { jurisdiction: 'XX', lines: [] },
      () => ({}),
      { provider: 'test' }
    );
    expect(result).toMatchObject({ subtotal: 0, taxTotal: 0, total: 0, breakdown: [] });
  });
});
