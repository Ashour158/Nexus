import { expect, it } from 'vitest';
import { describeDelivery } from '../report-delivery.js';

it('does not represent missing, pending or failed transport receipts as sent', () => {
  const rows = ['QUEUED', 'SENT', 'FAILED'].map(status => ({ status, count: 1, run: 'saved:a:1' }));
  expect(describeDelivery([], 1)).toMatch(/unavailable/);
  expect(describeDelivery(rows, 4)).toBe('1 of 4 accepted by mail server · 1 failed or withheld · 1 pending · 1 unconfirmed');
  expect(describeDelivery(rows, 2)).toMatch(/Unexpected/);
});
