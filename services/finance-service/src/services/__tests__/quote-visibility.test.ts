import { expect, it } from 'vitest';
import { visibleQuoteData } from '../quote-visibility.js';

const revision = {
  snapshot: {
    marginTotal: '32.32', total: '150.00',
    pricingBreakdown: { marginTotal: 32.32, lineMargins: [{ unitCost: 23 }], tax: 12 },
  },
  diffs: [
    { field: 'marginTotal', from: '22', to: '32.32' },
    { field: 'total', from: '125', to: '150' },
  ],
};

it('redacts margins from quote revisions, breakdowns and diff values without changing the source', () => {
  const view = visibleQuoteData({ permissions: ['quotes:read'], roles: ['sales'] }, [revision]);
  expect(view).toEqual([{
    snapshot: { total: '150.00', pricingBreakdown: { tax: 12 } },
    diffs: [{ field: 'total', from: '125', to: '150' }],
  }]);
  expect(revision.snapshot.marginTotal).toBe('32.32');
});

it.each([
  { roles: ['admin'], permissions: [] },
  { roles: ['manager'], permissions: ['quotes:approve'] },
  { roles: [], permissions: ['*'] },
])('preserves margin values for authorized users %o', user => {
  expect(visibleQuoteData(user, revision)).toBe(revision);
});
