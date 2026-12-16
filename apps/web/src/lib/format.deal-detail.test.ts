import { describe, expect, it } from 'vitest';
import { formatCurrency } from './format';

/**
 * The literal in this file is pinned by a second test in the API package
 * (services/crm-service/src/routes/duplicates-check.test.ts), which asserts that
 * a duplicate-check deal detail reads 'EGP 12,000 - Negotiation'. The two tests
 * do not import each other: they simply have to agree on the string, so if either
 * formatter's options change, one of them goes red instead of the warning and the
 * record page quietly showing the same deal two different ways.
 */
describe('formatCurrency: the deal duplicate warning depends on this literal', () => {
  it('formats EGP 12,000 the way the duplicate warning shows it', () => {
    expect(formatCurrency(12000, 'EGP')).toBe('EGP 12,000');
  });
});
