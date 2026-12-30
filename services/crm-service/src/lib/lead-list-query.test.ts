import { expect, it } from 'vitest';
import { leadListQuery } from './lead-list-query.js';

it('allows an imported seller to filter by their own signed ID only', () => {
  const query = leadListQuery('sales-rep-26');
  expect(query.safeParse({ ownerId: 'sales-rep-26' }).success).toBe(true);
  expect(query.safeParse({ ownerId: 'other-short-key' }).success).toBe(false);
  expect(query.safeParse({ ownerId: 'ckx1234567890123456789012' }).success).toBe(true);
  expect(query.safeParse({ ownerId: ['sales-rep-26'] }).success).toBe(false);
  expect(query.safeParse({ queue: 'invalid' }).success).toBe(false);
  expect(query.safeParse({ ownerId: 'sales-rep-26', queue: 'overdue' }).success).toBe(true);
});
