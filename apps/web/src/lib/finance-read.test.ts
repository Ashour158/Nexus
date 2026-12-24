import { expect, it } from 'vitest';
import { recordUnavailable, retryFinanceRead } from './finance-read';

it.each([{ status: 404 }, { response: { status: 404 } }, { status: 403 }, { code: 'FORBIDDEN' }])(
  'preserves the access boundary without retrying %o', error => {
    expect(recordUnavailable(error)).toBe(true);
    expect(retryFinanceRead(0, error)).toBe(false);
  },
);

it('distinguishes a transient outage from denied access', () => {
  const error = { status: 503 };
  expect(recordUnavailable(error)).toBe(false);
  expect(retryFinanceRead(0, error)).toBe(true);
  expect(retryFinanceRead(2, error)).toBe(false);
});
