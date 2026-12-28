import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from './desk-reconcile.mjs';

function snapshot() {
  const scope = { pairId: 'paired', epoch: 2, accountId: 'a' };
  const link = { ...scope, requesterId: 'person', confirmed: true };
  const row = {
    ...link,
    sourceId: 'old',
    historyDigest: 'b'.repeat(64),
    visibilityDigest: 'a'.repeat(64),
    attachmentDigest: 'c'.repeat(64),
    dueAt: null,
    period: '2026-07',
    currency: 'KWD',
    scale: 3,
    minorUnits: '90071992547409931',
    attributionVersion: 'v1',
  };
  return {
    ...scope,
    crmTenantId: 'crm',
    deskTenantId: 'desk',
    capturedAt: new Date().toISOString(),
    links: [link],
    crm: [{ ...scope, tenantId: 'crm', status: 'CONFIRMED', intentId: 'intent', remoteId: 'case' }],
    desk: [{ ...link, tenantId: 'desk', intentId: 'intent', ticketId: 'case' }],
    legacy: [{ ...row, tenantId: 'crm' }],
    shadow: [{ ...row, tenantId: 'desk', writer: 'CRM', effects: 0 }],
  };
}
test('preserves three-decimal source precision', () => {
  assert.deepEqual(reconcile(snapshot()).minorTotals, { '2026-07/KWD/3/v1': '90071992547409931' });
});
for (const [code, change] of Object.entries({
  wrong_scope: (x) => (x.desk[0].tenantId = 'other'),
  stale_export: (x) => (x.capturedAt = 'invalid'),
  ambiguous_identity: (x) => x.links.push({ ...x.links[0], accountId: 'other' }),
  missing_receipt: (x) => (x.desk = []),
  orphan_case: (x) => (x.crm = []),
  unconfirmed_intent: (x) => (x.crm[0].status = 'PENDING'),
  requester_mismatch: (x) => (x.desk[0].requesterId = 'other'),
  case_conflict: (x) => (x.desk[0].ticketId = 'other'),
  active_shadow: (x) => x.shadow[0].effects++,
  visibilityDigest: (x) => (x.shadow[0].visibilityDigest = null),
  minorUnits: (x) => (x.shadow[0].minorUnits = '1'),
  dueAt: (x) => (x.shadow[0].dueAt = '2020-01-01'),
  invalid_or_duplicate_key: (x) => x.desk.push(x.desk[0]),
})) {
  test(code, () => {
    const x = snapshot();
    change(x);
    const result = reconcile(x);
    assert.equal(result.issues[code], 1);
    assert.equal(result.minorTotals, null);
  });
}

test('a receipt or history assigned to a colleague on the same account blocks cutover', () => {
  const x = snapshot();
  x.links = [
    {
      accountId: 'a',
      confirmed: true,
      requesters: [
        { confirmed: true, contactId: 'one', requesterId: 'person' },
        { confirmed: true, contactId: 'two', requesterId: 'other' },
      ],
    },
  ];
  for (const row of [...x.crm, ...x.desk, ...x.legacy, ...x.shadow]) row.contactId = 'one';
  assert.equal(reconcile(x).ok, true);
  x.desk[0].requesterId = 'other';
  x.shadow[0].contactId = 'two';
  assert.deepEqual(reconcile(x).issues, { requester_mismatch: 1, history_identity: 1 });
});
