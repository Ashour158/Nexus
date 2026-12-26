'use strict';

const assert = require('node:assert/strict');

// Called after the synthetic first sale. No production host, credentials or external recipients.
module.exports = async function roleHandoff({ actors, base, req, uid, id, ids }) {
  assert.ok(base === 'https://pilot.test' || /^http:\/\/(?:127\.0\.0\.1:\d+|localhost:3100)$/.test(base), 'Expected disposable host');
  assert.match(String(id), /^\d+$/);
  const { SUPER_ADMIN: admin, SALES_MANAGER: manager, SALES_REP: rep, FINANCE: finance } = actors;
  const claims = actor => JSON.parse(Buffer.from(actor.token.split('.')[1], 'base64url'));
  const tenant = claims(admin).tenantId;
  assert.ok(tenant);
  for (const [actor, role, prefix] of [[admin, 'SUPER_ADMIN', 'qa'], [rep, 'SALES_REP', 'sales_rep'],
    [manager, 'SALES_MANAGER', 'sales_manager'], [finance, 'FINANCE', 'finance']]) {
    const jwt = claims(actor);
    assert.ok(jwt.tenantId === tenant && jwt.roles.includes(role), 'Unexpected workspace or role');
    assert.ok(jwt.email === prefix + id + '@example.test', 'Expected synthetic example.test actor');
    assert.match(uid(actor), /^[a-zA-Z0-9_-]+$/);
  }
  const orderId = ids['orders/[id]'];
  assert.ok(orderId && ids['quotes/[id]'] && ids['invoices/[id]'], 'Run the sale and invoicing probe first');
  const order = await req(finance, 'finance/orders/' + orderId);
  assert.ok(order.id === orderId && order.quoteId === ids['quotes/[id]'] &&
    order.invoice?.id === ids['invoices/[id]'], 'Finance could not trace the order to the original quote and invoice');
  const account = await req(rep, 'crm/accounts/' + order.accountId);
  assert.ok(account.ownerId === uid(rep) && account.name === 'Pilot company', 'Unexpected test buyer');
  const orgPath = 'auth/users/' + uid(rep) + '/org';
  const initial = await req(admin, orgPath);
  assert.ok(initial.managerId == null, 'Refusing to modify a pre-existing reporting line');

  async function change(method, path, data) {
    const cookies = await admin.p.context().cookies(base);
    const response = await admin.p.request.fetch(base + '/bff/' + path, {
      method, data, maxRedirects: 0,
      headers: { Origin: base, Authorization: 'Bearer ' + admin.token,
        'x-csrf-token': cookies.find(c => c.name === 'csrf_token_client')?.value || '' },
    });
    assert.ok(response.ok(), method + ' failed (' + response.status() + ')');
  }
  const visible = async (actor, entity, key) =>
    (await req(actor, 'crm/' + entity + '/' + key + '/visibility')).readable;
  const labels = async (actor, keys) =>
    req(actor, 'crm/accounts/reference-labels?ids=' + keys.join(','));

  // Another owner's record must stay private even during the manager's temporary assignment.
  const outside = await req(admin, 'crm/accounts', {
    name: 'Unrelated handoff ' + id, ownerId: uid(admin), accountKind: 'ORGANIZATION', currency: 'USD',
  });
  const records = [['accounts', account.id]];
  if (order.dealId) records.push(['deals', order.dealId]);
  if (order.contactId) records.push(['contacts', order.contactId]);
  assert.ok(records.length > 1, 'Expected linked commercial records');
  async function managerAccess(expected) {
    for (const [entity, key] of records) {
      assert.equal(await visible(manager, entity, key), expected, 'Unexpected manager scope for ' + entity);
    }
    assert.equal(await visible(manager, 'accounts', outside.id), false, 'Non-report account exposed');
    const names = await labels(manager, [account.id, outside.id]);
    assert.ok(expected ? names.length === 1 && names[0].id === account.id && names[0].name === account.name :
      names.length === 0, 'Manager account labels disagree with reporting scope');
  }
  await managerAccess(false);
  try {
    await change('PATCH', orgPath, { managerId: uid(manager) });
    await managerAccess(true);
    await manager.p.goto(base + '/accounts/' + account.id, { waitUntil: 'domcontentloaded' });
    await manager.p.locator('main').getByText(account.name, { exact: true }).first().waitFor();
  } finally {
    await change('PATCH', orgPath, { managerId: null });
    assert.ok((await req(admin, orgPath)).managerId == null, 'Could not restore reporting line');
  }
  await managerAccess(false);
  await manager.p.reload({ waitUntil: 'domcontentloaded' });
  await manager.p.locator('main').getByText(/Record unavailable/i).first().waitFor();
  assert.equal(await manager.p.locator('main').getByText(account.name, { exact: true }).count(), 0);
  console.log('Verified manager assignment, non-report exclusion and revocation');

  async function financeAccess(expected) {
    assert.equal(await visible(finance, 'accounts', account.id), expected);
    const names = await labels(finance, [account.id]);
    assert.ok(expected ? names.length === 1 && names[0].name === account.name : names.length === 0,
      'Finance label scope did not match account visibility');
    const page = finance.p;
    await page.goto(base + '/orders/' + orderId, { waitUntil: 'domcontentloaded' });
    const main = page.locator('main');
    await main.getByRole('link', { name: /Open invoice/i }).first().waitFor();
    const link = main.locator('a[href="/accounts/' + account.id + '"]');
    if (expected) {
      await link.waitFor();
      assert.equal((await link.innerText()).trim(), account.name);
    } else {
      await main.getByText('Account', { exact: true }).first().locator('..').getByText('Unavailable in your scope').waitFor();
      assert.equal(await link.count(), 0);
    }
  }
  const shares = await req(admin, 'crm/sharing/manual?module=account&recordId=' + account.id);
  assert.ok(!shares.some(s => s.granteeType === 'USER' && s.granteeId === uid(finance)),
    'Refusing to overwrite existing finance access');
  // A newly provisioned workspace explicitly shares the account directory
  // with Finance. Manual grants are additive, so removing one alone cannot
  // revoke the role grant. Exercise both policies in this disposable workspace.
  const rules = await req(admin, 'crm/sharing/rules?module=account');
  const directory = rules.filter(rule => rule.module === 'account' && rule.isActive &&
    rule.name === 'Finance account directory' && rule.sourceType === 'ALL' && rule.sourceValue === 'account' &&
    rule.targetType === 'ROLE' && rule.targetValue === 'FINANCE' && rule.accessLevel === 'READ');
  assert.equal(directory.length, 1, 'Expected the provisioned read-only Finance directory rule');
  const rulePath = 'crm/sharing/rules/' + directory[0].id;
  await financeAccess(true);
  try {
    await change('PATCH', rulePath, { isActive: false });
    await financeAccess(false);
    const grant = await req(admin, 'crm/sharing/manual', {
      module: 'account', recordId: account.id, granteeType: 'USER', granteeId: uid(finance), accessLevel: 'READ',
    });
    try {
      await financeAccess(true);
      assert.equal(await visible(finance, 'accounts', outside.id), false, 'Manual grant exposed unrelated account');
    } finally {
      await change('DELETE', 'crm/sharing/manual/' + grant.id);
    }
    await financeAccess(false);
  } finally {
    await change('PATCH', rulePath, { isActive: true });
  }
  await financeAccess(true);
  console.log('Verified Finance directory, private order labels, explicit share, revocation and restored policy');
};
