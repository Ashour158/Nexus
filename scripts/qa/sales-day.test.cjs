'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { syntheticContext } = require('./sales-day.cjs');

const base = 'http://127.0.0.1:3000';
const id = 1700000000000;
function actor(role, claims = {}) {
  const email = (role === 'SUPER_ADMIN' ? 'qa' : role.toLowerCase()) + id + '@example.test';
  const payload = { sub: role, email, roles: [role], tenantId: 'test1', ...claims };
  const token = 'synthetic.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.synthetic';
  return { token, p: { url: () => base + '/dashboard' } };
}

test('blocks live origins, existing tenant users and actor mixups before the first request', () => {
  const admin = actor('SUPER_ADMIN');
  const actors = { SUPER_ADMIN: admin, SALES_REP: actor('SALES_REP') };
  for (const host of ['https://example.com', 'http://127.0.0.1:3000@outside.test', 'https://pilot.test/path']) {
    assert.throws(() => syntheticContext({ actors, base: host, id }));
  }
  for (const claims of [{ email: 'someone@example.test' }, { tenantId: 'test2' }, { roles: ['ADMIN'] }]) {
    assert.throws(() => syntheticContext({ actors: { ...actors, SALES_REP: actor('SALES_REP', claims) }, base, id }));
  }
});

test('restricts calls to the BFF on the same origin with redirects disabled', async () => {
  const admin = actor('SUPER_ADMIN');
  const context = syntheticContext({ actors: { SUPER_ADMIN: admin }, base, id });
  assert.equal(context.uid(admin), 'SUPER_ADMIN');
  let calls = 0;
  admin.p.context = () => ({ cookies: async () => [{ name: 'csrf_token_client', value: 'fixture' }] });
  admin.p.request = { fetch: async (url, options) => {
    calls++;
    assert.equal(url, base + '/bff/crm/accounts');
    assert.equal(options.method, 'POST');
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.headers['x-csrf-token'], 'fixture');
    return { ok: () => true, status: () => 201, json: async () => ({ success: true, data: { id: 'test' } }) };
  } };
  await assert.rejects(context.req(admin, '../outside'));
  await assert.rejects(context.req(actor('SUPER_ADMIN'), 'crm/accounts'));
  assert.equal(calls, 0);
  assert.deepEqual(await context.req(admin, 'crm/accounts', { name: 'Synthetic' }), { id: 'test' });
  assert.equal(calls, 1);
});
