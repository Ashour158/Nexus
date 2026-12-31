import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutover, inspect } from './reporting-cutover.mjs';

const books = { contacts: 6, orders: 3, quotes: 1, deals: 1, invoices: 0, leads: 0 };
const response = (overrides = {}) => ({ success: true, data: {
  books, checked: 11, repaired: 0, mismatches: 0, dealMismatches: 0,
  stalled: false, tenantId: 'tenant', revision: 3, coverage: { contacts: { source: 5, projected: 5 }, orders: { source: 3, projected: 3 } }, ...overrides,
} });
test('fails closed on stale servers, partial scans, stalled delivery and cross-tenant results', () => {
  for (const bad of [{ revision: undefined }, { books: {} }, { checked: 5 }, { stalled: true },
    { tenantId: 'another' }, { dealMismatches: 1 }, { repaired: 1 }, { mismatches: -1 }]) {
    assert.throws(() => inspect(response(bad), 'tenant'));
  }
});
test('requires independently verified projection counts, including cancellations and excluding deleted contacts', () => {
  assert.throws(() => inspect(response({ coverage: undefined }), 'tenant'), /coverage/);
  const coverage = { contacts: { source: 5, projected: 6 }, orders: { source: 3, projected: 3 } };
  assert.throws(() => inspect(response({ coverage }), 'tenant'), /coverage/);
  assert.throws(() => inspect(response({ revision: 2 }), 'tenant'), /preflight/);
});
test('repairs once then requires two stable full reads', async () => {
  const calls = [];
  const run = await cutover(async method => {
    calls.push(method);
    return response(calls.length === 1 ? { mismatches: 2 } : method === 'POST' ? { repaired: 2 } : {});
  }, 'tenant', true);
  assert.deepEqual(calls, ['GET', 'POST', 'GET', 'GET']);
  assert.equal(run.repaired, 2);
});
test('read-only run never repairs and changed counts block cutover', async () => {
  await assert.rejects(() => cutover(async method => { assert.equal(method, 'GET'); return response({ mismatches: 1 }); },
    'tenant', false), /Unresolved/);
  let n = 0;
  await assert.rejects(() => cutover(async () => response(++n === 3 ? { books: { ...books, contacts: 5 }, checked: 10 } : {}),
    'tenant', false), /drift/);
});
