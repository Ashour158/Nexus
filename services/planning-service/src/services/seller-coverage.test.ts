import { expect, it } from 'vitest';
import { checkCoverage, type Ledger } from './forecast-ledger.js';

it('counts only sales participants, once per ID, not viewers in the org chart', () => {
  const ledger = { baseCurrency: 'USD', chart: [{ userId: 'viewer' }, { userId: 'support' }],
    reps: [{ repId: 'seller', repName: 'Seller' }, { repId: 'seller', repName: 'Seller' },
      { repId: 'quota', repName: 'Quota', quotaCurrency: 'USD', quota: 200 }] } as unknown as Ledger;
  expect(checkCoverage(ledger)).toMatchObject({ expected: 2, missing: [
    { repId: 'seller', gaps: ['submission','comparable quota'] },
    { repId: 'quota', gaps: ['submission'] },
  ] });
});
