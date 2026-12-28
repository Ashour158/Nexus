import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepare } from './desk-pair.mjs';
function pair() {
  return {
    pairId: 'pair',
    epoch: 1,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    crmTenantId: 'one',
    deskTenantId: 'two',
    crmOrigin: 'https://crm.example.test',
    deskOrigin: 'https://desk.example.test',
    crmApproval: 'approvalA',
    deskApproval: 'approvalB',
    crmEntitled: true,
    deskEntitled: true,
    links: [
      {
        accountId: 'a',
        requesterId: 'person',
        requesterEmail: 'user@example.test',
        confirmed: true,
        scopes: ['account', 'referral', 'summary', 'create'],
        crmActors: ['crm-user'],
        deskActors: ['agent'],
      },
    ],
  };
}
test('CRM receives no requester identity, grants match and rotate', () => {
  const source = pair();
  const { crm, desk } = prepare([source]);
  assert.equal(crm[0].secret, desk[0].secret);
  assert.notEqual(crm[0].secret, prepare([source]).crm[0].secret);
  assert.equal(JSON.stringify(crm).includes('requester'), false);
  assert.equal(desk[0].links[0].requesterId, 'person');
});
for (const [label, mutate] of Object.entries({
  approval: (x) => (x.crmApproval = x.deskApproval),
  plan: (x) => (x.deskEntitled = false),
  scheme: (x) => (x.crmOrigin = 'http://crm.example.test'),
  expiry: (x) => (x.expiresAt = new Date(0).toISOString()),
  scope: (x) => (x.links[0].scopes = ['create']),
  unverified: (x) => (x.links[0].confirmed = false),
  empty: (x) => (x.links[0].crmActors = []),
  collision: (x) => x.links.push({ ...x.links[0], accountId: 'other' }),
})) {
  test('reject ' + label, () => {
    const x = pair();
    mutate(x);
    assert.throws(() => prepare([x]));
  });
}

test('separates equipment authority from conversations and requester identity', () => {
  const input = pair();
  input.assetOrigin = 'https://assets.example.test';
  input.links[0].customerId = 'c';
  input.links[0].scopes.push('units', 'conversation', 'attachment', 'reply', 'referrals');
  const { finance, assets, crm, desk } = prepare([input]);
  assert.equal(finance[0].secret, assets[0].secret);
  assert.notEqual(finance[0].secret, crm[0].secret);
  assert.deepEqual(finance[0].links[0].scopes, ['units']);
  assert.equal(assets[0].links[0].customerId, 'c');
  assert.ok(!JSON.stringify(finance).includes('requester'));
  assert.ok(!desk[0].links[0].scopes.includes('units'));
  delete input.links[0].customerId;
  assert.throws(() => prepare([input]));
});
for (const scope of ['reply', 'attachment', 'referrals']) {
  test('reject unbound ' + scope, () => {
    const x = pair();
    x.links[0].scopes = ['summary', scope];
    assert.throws(() => prepare([x]));
  });
}

test('multiple confirmed contacts disclose Desk identities only to Desk and reject duplicates', () => {
  const x = pair(),
    link = x.links[0];
  delete link.requesterId;
  delete link.requesterEmail;
  link.requesters = ['one', 'two'].map((contactId) => ({
    confirmed: true,
    contactId,
    requesterId: 'desk-' + contactId,
    requesterEmail: contactId + '@example.test',
  }));
  const { crm, desk } = prepare([x]);
  assert.deepEqual(crm[0].links[0].requesters, [
    { contactId: 'one', confirmed: true },
    { contactId: 'two', confirmed: true },
  ]);
  assert.deepEqual(desk[0].links[0].requesters, link.requesters);
  for (const bad of [
    { confirmed: false },
    { contactId: 'one' },
    { requesterId: 'desk-one' },
    { requesterEmail: 'ONE@example.test' },
  ]) {
    const dup = structuredClone(x);
    Object.assign(dup.links[0].requesters[1], bad);
    assert.throws(() => prepare([dup]));
  }
});
