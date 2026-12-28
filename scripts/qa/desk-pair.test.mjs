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
