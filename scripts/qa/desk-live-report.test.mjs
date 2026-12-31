import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from './desk-live-report.mjs';

test('live priority gate distinguishes a genuine empty result from outage, drift or impending expiry', () => {
  const now = Date.now();
  const data = { connected: true, cases: [], total: 0, priorities: [], asOf: new Date(now).toISOString(),
    expiresAt: new Date(now + 864000000).toISOString(), deskExpiresAt: new Date(now + 864000000).toISOString() };
  assert.equal(inspect(data, now).cases, 0);
  for (const patch of [{ deskExpiresAt: undefined }, {deskExpiresAt: new Date(now + 10000).toISOString()},
    {deskExpiresAt:new Date(now + 800000000).toISOString()}, { connected: false }, { priorities: undefined }, { total: 1 },
    { asOf: new Date(now - 140000).toISOString() }, { expiresAt: new Date(now + 10000).toISOString() }])
    assert.throws(() => inspect({ ...data, ...patch }, now));
  assert.equal(inspect({ ...data, total: 22, priorities: [{ priority: 'HIGH', count: 22 }],
    cases: Array.from({length: 10}, () => ({ priority: 'HIGH' })) }, now).cases, 22);
});
