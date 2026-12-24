import { expect, it } from 'vitest';
import { salesPageAllowed } from './sales-page-access';

it('prevents direct links from mounting unavailable sales forms or the duplicate scanner', () => {
  const show = (path:string) => salesPageAllowed(path,['SALES_REP'],false,p => ['deals:read','accounts:read','activities:read'].includes(p));
  expect(show('/deals/abc')).toBe(true);
  expect(show('/deals/new')).toBe(false);
  expect(show('/deals/abc/edit')).toBe(false);
  expect(show('/tasks')).toBe(true);
  expect(show('/accounts/duplicates')).toBe(false);
  expect(show('/settings/account')).toBe(true);
});
