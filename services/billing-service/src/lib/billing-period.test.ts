import { expect, it } from 'vitest';
import { advancePeriod } from './billing-period.js';

it('preserves the UTC billing day across short months, quarters and leap years', () => {
  const jan = new Date('2027-01-31T23:45:00Z');
  const feb = advancePeriod(jan, 'MONTHLY');
  expect(feb.toISOString()).toBe('2027-02-28T23:45:00.000Z');
  expect(advancePeriod(feb, 'MONTHLY', 31).getUTCDate()).toBe(31);
  expect(advancePeriod(jan, 'QUARTERLY').toISOString()).toBe('2027-04-30T23:45:00.000Z');
  expect(advancePeriod(new Date('2028-02-29Z'), 'ANNUAL').toISOString()).toBe('2029-02-28T00:00:00.000Z');
  expect(advancePeriod(jan, 'WEEKLY').toISOString()).toBe('2027-02-07T23:45:00.000Z');
});
