// Run only after provisioning a fresh, isolated staging tenant. Never send or launch.
const assert = require('node:assert/strict');

module.exports = async function operations({ actors, base, id }) {
  assert.match(base, /^http:\/\/(?:127\.0\.0\.1:\d+|localhost:3100)$/);
  const marketing = actors.MARKETING.p;
  const support = actors.CUSTOMER_SUCCESS.p;
  const button = (p, name) => p.getByRole('button', { name, exact: true }).first();
  const name = 'Pilot campaign ' + id;
  await marketing.goto(base + '/campaigns/new');
  await marketing.locator('#name').fill(name);
  await button(marketing, 'Create campaign').click();
  await button(marketing, 'Edit draft').waitFor();
  await marketing.reload();
  await button(marketing, 'Edit draft').click();
  await marketing.getByLabel('Subject', { exact: true }).fill('Pilot preview');
  await marketing.getByLabel('Message body', { exact: true }).fill('<p>Draft for review</p>');
  await marketing.frameLocator('iframe[title="Draft preview"]').getByText('Draft for review').waitFor();
  await button(marketing, 'Save draft').click();
  await button(marketing, 'Edit draft').waitFor();
  await marketing.reload();
  await marketing.getByText('Draft for review', { exact: true }).first().waitFor();
  await marketing.getByText(/Before sending, add audience/).waitFor();
  await marketing.goto(base + '/campaigns/journeys');
  await marketing.getByRole('combobox', { name: 'Campaign', exact: true }).getByRole('option', { name }).waitFor({ state: 'attached' });
  await marketing.getByLabel('Active workflow journey').waitFor();
  await marketing.getByLabel('Audience segment').waitFor();
  assert(await button(marketing, 'Create journey').isDisabled());
  console.log('Verified editable campaign, preview, reload and incomplete launch guard');

  await support.goto(base + '/tickets');
  await button(support, 'New ticket').click();
  await support.locator('#ticket-subject').fill('Pilot issue ' + id);
  await button(support, 'Create ticket').click();
  await support.getByText('No policy applied', { exact: true }).waitFor();
  await support.locator('#status-select').selectOption('RESOLVED');
  await support.getByLabel('Resolution note').fill('Unable to complete before reply');
  await support.getByText('Assign a resolver first.').waitFor();
  await support.getByText(/Save a public reply before marking/).waitFor();
  assert(await button(support, 'Resolve ticket').isDisabled());
  await button(support, 'Cancel').click();
  await support.reload();
  await support.locator('#status-select option[value="RESOLVED"]').waitFor({ state: 'attached' });
  console.log('Verified no SLA coverage and blocked unanswered resolution');

  // This ticket has no customer address or linked account. No external delivery.
  const ticketId = new URL(support.url()).pathname.split('/').filter(Boolean).at(-1);
  assert.match(ticketId,/^[a-zA-Z0-9_-]+$/);
  const token = actors.CUSTOMER_SUCCESS.token;
  const agent = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  assert.equal(agent.email, 'customer_success' + id + '@example.test');
  const detailPath = '/bff/tickets/tickets/' + ticketId;
  const get = async path => {
    const r = await support.request.get(base + path, {
      headers:{Authorization:'Bearer ' + token}, maxRedirects:0,
    });
    assert.equal(r.status(),200);
    return (await r.json()).data;
  };
  const post = async (suffix, trigger) => {
    const [r] = await Promise.all([
      support.waitForResponse(r => r.request().method()==='POST' && new URL(r.url()).pathname===detailPath + suffix),
      trigger(),
    ]);
    assert(r.ok(), suffix + ' failed ' + r.status());
    return (await r.json()).data;
  };
  const created = await get(detailPath);
  assert.equal(created.subject, 'Pilot issue ' + id);
  assert(!created.accountId && !created.requesterEmail && !created.requesterContactId);
  const assigned = await post('/assign', () => support.locator('#assignee-select').selectOption(agent.sub));
  assert.equal(assigned.assigneeId,agent.sub);
  const reply = support.getByLabel('Public reply text');
  await reply.fill('Pilot support confirmed the service has been restored.');
  await post('/comments', () => button(support,'Post public reply').click());
  const replied = await get(detailPath);
  assert(Number.isFinite(Date.parse(replied.firstRespondedAt)));
  await support.reload();
  const status = support.locator('#status-select');
  await status.selectOption('RESOLVED');
  await support.getByLabel('Resolution note').fill('Confirmed service restoration with the pilot requester.');
  const resolved = await post('/transition', () => button(support,'Resolve ticket').click());
  assert.equal(resolved.status,'RESOLVED');
  assert(Date.parse(resolved.resolvedAt)>=Date.parse(replied.firstRespondedAt));
  const survey = await get('/bff/tickets/csat/tickets/' + ticketId);
  assert.equal(survey.status,'PENDING');
  assert.equal(survey.sentAt,null);
  assert.equal(Object.hasOwn(survey,'token'),false);
  await support.reload();
  const reopened = await post('/transition', () => status.selectOption('OPEN'));
  assert.equal(reopened.status,'OPEN');
  assert.equal(reopened.resolvedAt,null);
  assert.equal(reopened.reopenCount,1);
  assert.equal((await get('/bff/tickets/csat/tickets/' + ticketId)).status,'EXPIRED');
  await support.reload();
  await support.getByText('Reopened 1×',{exact:true}).waitFor();
  assert.equal((await get(detailPath)).assigneeId,agent.sub);
  console.log('Verified support assignment, first response, resolution, pending survey and persisted reopen');

  if (process.env.NEXUS_EXTENDED_QA !== '1') return;
  // Isolated accounting references only. Never attach customer data or issue an invoice.
  const ledgerPath = detailPath + '/service-ledger';
  assert.equal(await button(support, 'Show service costs and contribution').count(), 0);
  const denied = await support.request.get(base + ledgerPath, {
    headers: { Authorization: 'Bearer ' + token }, maxRedirects: 0,
  });
  assert.equal(denied.status(), 403);
  const admin = actors.ADMIN.p;
  await admin.goto(base + '/tickets/' + ticketId);
  const openLedger = async () => button(admin, 'Show service costs and contribution').click();
  await openLedger();
  await admin.getByText('No financial evidence posted.', { exact: true }).waitFor();
  const submit = async name => {
    const [response] = await Promise.all([
      admin.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === ledgerPath),
      button(admin, name).click(),
    ]);
    assert.equal(response.status(), 201);
    assert.equal((await response.json()).data.replay, false);
  };
  const record = async (kind, amount, reference) => {
    await admin.locator('select[name="category"]').selectOption(kind);
    await admin.locator('select[name="currency"]').selectOption('KWD');
    await admin.getByLabel('Actual amount', { exact: true }).fill(amount);
    await admin.getByLabel('Unique accounting line reference', { exact: true }).fill(reference);
    await submit('Record entry');
    await button(admin, 'Reverse ' + reference).waitFor();
  };
  const costReference = 'DRILL-COST-' + id;
  await record('LABOR', '12.345', costReference);
  await admin.getByText(/Needs both revenue and cost evidence/).waitFor();
  await record('REVENUE', '16.000', 'DRILL-GL-' + id);
  await admin.getByText(/^KWD · Revenue 16\.000 · Costs 12\.345 · Contribution 3\.655$/).waitFor();
  await admin.reload();
  await openLedger();
  await admin.getByText(/^KWD · Revenue 16\.000 · Costs 12\.345 · Contribution 3\.655$/).waitFor();
  await button(admin, 'Reverse ' + costReference).click();
  await admin.getByLabel('Reason for reversal', { exact: true }).fill('Correct isolated test allocation');
  await submit('Confirm reversal');
  await admin.getByText('Correct isolated test allocation', { exact: true }).waitFor();
  await admin.reload();
  await openLedger();
  await admin.getByText(/Costs 0\.000 .*Contribution Needs both/).waitFor();
  assert.equal(await button(admin, 'Reverse ' + costReference).count(), 0);
  console.log('Verified ticket ledger, exact KWD contribution, persisted reversal and support denial');

};
