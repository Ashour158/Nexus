import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  evaluateMarginGuardrails,
  resolveBestMarginRule,
  type MarginRuleRecord,
} from '../margin-guardrails.js';

function makeRule(overrides: Partial<MarginRuleRecord> = {}): MarginRuleRecord {
  return {
    id: 'mr_default',
    name: 'Tenant Baseline',
    legalEntityId: null,
    priceBookId: null,
    productCategory: null,
    productId: null,
    minMarginPct: 15,
    warnMarginPct: 22,
    approverRole: 'SALES_DIRECTOR',
    priority: 0,
    isActive: true,
    ...overrides,
  };
}

describe('MarginRule specificity precedence', () => {
  const rules: MarginRuleRecord[] = [
    makeRule({ id: 'r_tenant', name: 'Tenant Default', minMarginPct: 12 }),
    makeRule({ id: 'r_le', name: 'KSA Entity', legalEntityId: 'le_ksa', minMarginPct: 18 }),
    makeRule({ id: 'r_pb', name: 'Enterprise PB', priceBookId: 'pb_ent', minMarginPct: 20 }),
    makeRule({ id: 'r_cat', name: 'Hardware Cat', productCategory: 'Hardware', minMarginPct: 8 }),
    makeRule({
      id: 'r_prod',
      name: 'Flagship SKU',
      productId: 'prod_flagship',
      minMarginPct: 35,
      approverRole: 'CFO',
    }),
  ];

  it('ranks Product > Category > PriceBook > LegalEntity > TenantDefault', () => {
    expect(
      resolveBestMarginRule(rules, {
        legalEntityId: 'le_ksa',
        priceBookId: 'pb_ent',
        productCategory: 'hardware',
        productId: 'prod_flagship',
      })?.id
    ).toBe('r_prod');

    expect(
      resolveBestMarginRule(rules, {
        legalEntityId: 'le_ksa',
        priceBookId: 'pb_ent',
        productCategory: 'HARDWARE',
        productId: 'prod_other',
      })?.id
    ).toBe('r_cat');

    expect(
      resolveBestMarginRule(rules, {
        legalEntityId: 'le_ksa',
        priceBookId: 'pb_ent',
        productCategory: 'Services',
      })?.id
    ).toBe('r_pb');

    expect(
      resolveBestMarginRule(rules, {
        legalEntityId: 'le_ksa',
        priceBookId: 'pb_other',
      })?.id
    ).toBe('r_le');

    expect(
      resolveBestMarginRule(rules, {
        legalEntityId: 'le_egy',
      })?.id
    ).toBe('r_tenant');
  });

  it('breaks equal-specificity ties using priority DESC and ignores inactive rules', () => {
    const tied: MarginRuleRecord[] = [
      makeRule({ id: 'low', priority: 1, minMarginPct: 10 }),
      makeRule({ id: 'high', priority: 10, minMarginPct: 25 }),
      makeRule({ id: 'disabled', priority: 99, minMarginPct: 50, isActive: false }),
    ];
    expect(resolveBestMarginRule(tied, {})?.id).toBe('high');
  });
});

describe('evaluateMarginGuardrails', () => {
  it('triggers approval and identifies approverRole when quote margin breaches floor', () => {
    const result = evaluateMarginGuardrails({
      rules: [
        makeRule({
          id: 'r_ksa',
          name: 'KSA Floor',
          legalEntityId: 'le_ksa',
          minMarginPct: 25,
          warnMarginPct: 30,
          approverRole: 'VP_FINANCE',
        }),
      ],
      legalEntityId: 'le_ksa',
      subtotal: new Decimal(1000),
      lines: [
        {
          productId: 'p1',
          productName: 'CRM Seat',
          quantity: 10,
          lineRevenue: new Decimal(1000),
          unitCost: new Decimal(80), // cost 800 → 20% margin < 25%
        },
      ],
    });

    expect(result.marginable).toBe(true);
    expect(result.marginTotal).toBe(200);
    expect(result.marginPercent).toBe(20);
    expect(result.floorBreached).toBe(true);
    expect(result.approverRole).toBe('VP_FINANCE');
    expect(result.breachReasons[0]).toContain('20.00%');
    expect(result.breachReasons[0]).toContain('25%');
  });

  it('surfaces advisory warning without blocking approval when between floor and warn threshold', () => {
    const result = evaluateMarginGuardrails({
      rules: [
        makeRule({
          minMarginPct: 15,
          warnMarginPct: 25,
          approverRole: 'SALES_DIRECTOR',
        }),
      ],
      subtotal: new Decimal(1000),
      lines: [
        {
          productId: 'p1',
          productName: 'CRM Seat',
          quantity: 10,
          lineRevenue: new Decimal(1000),
          unitCost: new Decimal(80), // 20% margin: above 15% floor, below 25% warn
        },
      ],
    });

    expect(result.floorBreached).toBe(false);
    expect(result.warningTriggered).toBe(true);
    expect(result.breachReasons).toHaveLength(0);
    expect(result.warnings[0]).toContain('20.00%');
  });

  it('enforces product-specific floor even when overall quote margin passes', () => {
    const result = evaluateMarginGuardrails({
      rules: [
        makeRule({ id: 'r_base', name: 'Base', minMarginPct: 10, warnMarginPct: null }),
        makeRule({
          id: 'r_license',
          name: 'License Margin Lock',
          productId: 'p_lic',
          minMarginPct: 60,
          warnMarginPct: 70,
          approverRole: 'CFO',
        }),
      ],
      subtotal: new Decimal(1000),
      lines: [
        {
          productId: 'p_lic',
          productName: 'Core License',
          quantity: 1,
          lineRevenue: new Decimal(500),
          unitCost: new Decimal(300), // 40% < 60% product rule
        },
        {
          productId: 'p_svc',
          productName: 'Consulting',
          quantity: 1,
          lineRevenue: new Decimal(500),
          unitCost: new Decimal(50), // 90% margin → quote total = 65%
        },
      ],
    });

    expect(result.marginPercent).toBe(65);
    expect(result.floorBreached).toBe(true);
    expect(result.approverRole).toBe('CFO');
    expect(result.breachReasons[0]).toContain('Core License');
  });

  it('falls back cleanly to fallbackMinMarginPct when no DB rules exist', () => {
    const result = evaluateMarginGuardrails({
      rules: [],
      subtotal: new Decimal(1000),
      fallbackMinMarginPct: 10,
      lines: [
        {
          productId: 'p1',
          productName: 'Widget',
          quantity: 1,
          lineRevenue: new Decimal(1000),
          unitCost: new Decimal(950), // 5% < 10%
        },
      ],
    });

    expect(result.floorBreached).toBe(true);
    expect(result.breachReasons[0]).toBe('Total margin 5.00% is below the 10% floor');
  });
});
