import { describe, expect, it } from 'vitest';
import { formatCurrency } from '@/lib/format';
import { dealTotals } from './deal-totals';

describe('deal totals', () => {
  it('groups decimal amounts without implicitly converting currencies', () => {
    expect(dealTotals([
      { currency: 'EGP', amount: '150.75' },
      { currency: 'USD', amount: '10' },
      { currency: 'EGP', amount: '49.25' },
    ])).toBe([formatCurrency(200, 'EGP'), formatCurrency(10, 'USD')].join(' · '));
  });

  it('distinguishes an empty column from a real zero value', () => {
    expect(dealTotals([])).toBe('—');
    expect(dealTotals([{ currency: 'EGP', amount: '0' }])).toBe(formatCurrency(0, 'EGP'));
  });
});
