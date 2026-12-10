import { describe, expect, it } from 'vitest';
import {
  BASE_FIELDS,
  describeDefinition,
  matchesCondition,
  matchesDefinition,
  validateDefinition,
  type SegmentDefinition,
} from '../definition.js';

const CUSTOM = ['customTier'];

describe('segment definition validation', () => {
  it('accepts a definition over base fields and the tenant custom fields', () => {
    const def = validateDefinition(
      {
        module: 'contact',
        match: 'ALL',
        conditions: [
          { field: 'email', operator: 'contains', value: '@acme.com' },
          { field: 'customTier', operator: 'eq', value: 'gold' },
        ],
      },
      CUSTOM
    );
    expect(def.module).toBe('contact');
    expect(def.match).toBe('ALL');
    expect(def.conditions).toHaveLength(2);
  });

  it('refuses a field the module does not have', () => {
    expect(() =>
      validateDefinition({ module: 'contact', conditions: [{ field: 'amount', operator: 'gt', value: 1 }] }, CUSTOM)
    ).toThrow(/not a field on contact/);
  });

  it('refuses an empty condition list', () => {
    expect(() => validateDefinition({ module: 'deal', conditions: [] }, CUSTOM)).toThrow(/at least one condition/);
  });

  it('refuses an unknown operator', () => {
    expect(() =>
      validateDefinition({ module: 'deal', conditions: [{ field: 'amount', operator: 'roughly', value: 1 }] }, CUSTOM)
    ).toThrow(/unknown operator/);
  });

  it('refuses a value operator with no value and a value-less operator with one', () => {
    expect(() =>
      validateDefinition({ module: 'deal', conditions: [{ field: 'amount', operator: 'gt' }] }, CUSTOM)
    ).toThrow(/needs a value/);
    expect(() =>
      validateDefinition({ module: 'deal', conditions: [{ field: 'amount', operator: 'exists', value: 1 }] }, CUSTOM)
    ).toThrow(/takes no value/);
  });

  it('refuses a module it does not know', () => {
    expect(() => validateDefinition({ module: 'invoice', conditions: [] }, CUSTOM)).toThrow(/Unknown module/);
  });
});

describe('segment matching', () => {
  const def: SegmentDefinition = {
    module: 'contact',
    match: 'ALL',
    conditions: [
      { field: 'email', operator: 'contains', value: '@acme.com' },
      { field: 'customTier', operator: 'eq', value: 'gold' },
    ],
  };

  const gold = { id: 'c1', email: 'ada@acme.com', customTier: 'gold' };
  const silver = { id: 'c2', email: 'bob@acme.com', customTier: 'silver' };
  const elsewhere = { id: 'c3', email: 'cy@other.com', customTier: 'gold' };

  it('matches only the records that satisfy every condition', () => {
    expect(matchesDefinition(gold, def)).toBe(true);
    expect(matchesDefinition(silver, def)).toBe(false);
    expect(matchesDefinition(elsewhere, def)).toBe(false);
  });

  it('matches any condition when the segment says ANY', () => {
    const any: SegmentDefinition = { ...def, match: 'ANY' };
    expect(matchesDefinition(silver, any)).toBe(true);
    expect(matchesDefinition({ id: 'c4', email: 'x@nowhere.test', customTier: 'bronze' }, any)).toBe(false);
  });

  it('compares numbers as numbers, not as text', () => {
    expect(matchesCondition({ amount: 25000 }, { field: 'amount', operator: 'gt', value: 9000 })).toBe(true);
    expect(matchesCondition({ amount: 900 }, { field: 'amount', operator: 'gt', value: 9000 })).toBe(false);
  });

  it('compares dates as times', () => {
    expect(
      matchesCondition(
        { expectedCloseDate: '2026-12-20T00:00:00Z' },
        { field: 'expectedCloseDate', operator: 'lt', value: '2027-01-01T00:00:00Z' }
      )
    ).toBe(true);
  });

  it('never matches a missing field except for is_empty', () => {
    expect(matchesCondition({}, { field: 'email', operator: 'contains', value: 'a' })).toBe(false);
    expect(matchesCondition({}, { field: 'email', operator: 'is_empty' })).toBe(true);
    expect(matchesCondition({ email: 'a@b.c' }, { field: 'email', operator: 'exists' })).toBe(true);
  });

  it('reads back as a sentence', () => {
    expect(describeDefinition(def)).toBe(
      'Every contact where email contains "@acme.com" and customTier is gold'
    );
  });

  it('knows the base fields of each module', () => {
    expect(BASE_FIELDS.deal).toContain('amount');
    expect(BASE_FIELDS.contact).toContain('email');
    expect(BASE_FIELDS.account).toContain('industry');
  });
});
