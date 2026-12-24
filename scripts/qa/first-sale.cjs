// Isolated pilot only. No SQL edits, external addresses, injected grants or approval policies.
const assert = require('node:assert/strict');
module.exports = async function walk({ actors, b, base, id }) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const {
    SUPER_ADMIN: admin,
    SALES_REP: rep,
    SALES_MANAGER: manager,
    FINANCE: finance,
    READ_ONLY: reader,
  } = actors;
  const call = async (actor, path, body, method = body ? 'POST' : 'GET', expected) => {
    const response = await actor.p.request.fetch(base + '/bff/' + path, {
      method,
      headers: { Authorization: 'Bearer ' + actor.token, Origin: base },
      data: body,
    });
    const result = await response.json().catch(() => ({}));
    const message = [
      method,
      path.replace(/[a-z\d-]{20,}/gi, '[id]'),
      response.status(),
      result.error?.code,
    ].join(' ');
    if (expected) {
      assert.equal(response.status(), expected, message);
      return result;
    }
    assert(response.ok() && result.success !== false, message);
    return result;
  };
  const read = async (actor, path) => (await call(actor, path)).data;
  const until = async (label, fn) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const value = await fn();
      if (value) {
        console.log('Verified', label);
        return value;
      }
      await new Promise((done) => setTimeout(done, 1500));
    }
    throw Error('Timeout waiting for ' + label);
  };
  await call(admin, 'finance/currencies', {
    code: 'USD',
    name: 'US Dollar',
    symbol: '$',
    isBase: true,
    initialBaseOnly: true,
  });
  await call(
    admin,
    'finance/quotes/config/acceptance',
    { winDeal: true, createOrder: true, draftInvoice: true },
    'PUT',
  );
  const self = JSON.parse(Buffer.from(rep.token.split('.')[1], 'base64url')).sub;
  const directory = await read(rep, 'auth/me/directory');
  assert(directory.data.some((u) => u.id === self));
  assert(directory.data.every((u) => !u.email && !u.passwordHash && !u.userRoles));
  const [pipeline] = await read(rep, 'crm/pipelines');
  const stages = pipeline.stages ?? (await read(rep, 'crm/pipelines/' + pipeline.id + '/stages'));
  const lead = (
    await call(rep, 'crm/leads', {
      firstName: 'Pilot', gdprConsent: true,
      lastName: 'Buyer',
      ownerId: self,
      assignmentMode: 'manual',
      company: 'Pilot company',
      email: 'buyer' + id + '@example.test',
      source: 'MANUAL',
    })
  ).data;
  const converted = (
    await call(rep, 'crm/leads/' + lead.id + '/convert', {
      createDeal: true,
      dealName: 'First sale',
      accountName: 'Pilot company',
      dealAmount: 10000,
      pipelineId: pipeline.id,
      stageId: stages[0].id,
      expectedCloseDate: new Date(Date.now() + 14 * 86400000).toISOString(),
    })
  ).data;
  const dealId = converted.deal.id;
  console.log('Verified rep conversion');
  const product = (
    await call(finance, 'finance/products', {
      sku: 'PILOT-' + id,
      name: 'Annual plan',
      type: 'SERVICE',
      currency: 'USD',
      listPrice: 1000,
      cost: 400,
      billingType: 'RECURRING',
      billingPeriod: 'ANNUAL',
    })
  ).data;
  const quote = (
    await call(rep, 'finance/quotes', {
      dealId,
      accountId: converted.account.id,
      ownerId: self,
      contactId: converted.contact.id,
      name: 'First sale quote',
      paymentTerms:'NET_30',
      currency: 'USD',
      items: [{ productId: product.id, quantity: 10 }],
    })
  ).data.quote;
  const path = 'finance/quotes/' + quote.id;
  const proposal = await call(rep, path, { discountAmount: 2500 }, 'PATCH', 202);
  const approvalId = proposal.meta?.approvalRequestId ?? proposal.data?.requestId;
  assert(approvalId, 'Missing approval identity');
  const approve = 'workflow/approval/requests/' + approvalId + '/approve';
  await call(reader, approve, { comment: 'Must be denied' }, 'POST', 403);
  console.log('Verified read-only approval denied');
  const review = manager.p;
  await review.goto(base + '/approvals');
  assert(quote.quoteNumber, 'Quote reference missing');
  const row = review.getByRole('row').filter({ hasText: quote.quoteNumber });
  await row.getByRole('button', { name: 'Review', exact: true }).click();
  const dialog = review.getByRole('dialog', { name: 'Approval detail' });
  await dialog.getByRole('button', { name: 'Approve', exact: true }).waitFor();
  const metric = async (label) =>
    dialog
      .locator('dl > div')
      .filter({
        has: review.getByText(label, { exact: true }),
      })
      .locator('dd')
      .innerText();
  assert.equal(await metric('Quote number'), quote.quoteNumber);
  assert.equal(await metric('Currency'), 'USD');
  assert.equal(Number(await metric('Amount')), 7500);
  assert.equal(Number(await metric('Discount')), 2500);
  assert.equal(Number(await metric('Discount (%)')), 25);
  assert.equal(Number(await metric('Revision')), 2);
  const readerId = JSON.parse(Buffer.from(reader.token.split('.')[1], 'base64url')).sub;
  const delegates = dialog.getByLabel('Delegate for one day');
  await delegates.waitFor();
  // Check the live eligibility response as well as the rendered picker.
  const eligible = await read(manager, 'auth/me/directory?forApproval=true&limit=100');
  assert(eligible.data.length && !eligible.data.some((u) => u.id === readerId));
  assert(
    !(await delegates
      .locator('option')
      .evaluateAll((opts, id) => opts.some((opt) => opt.value === id), readerId)),
  );
  await dialog.getByPlaceholder('Comment (required to reject)').fill('Approved after review');
  const [decision] = await Promise.all([
    review.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        new URL(r.url()).pathname.endsWith('/approval/requests/' + approvalId + '/approve'),
    ),
    dialog.getByRole('button', { name: 'Approve', exact: true }).click(),
  ]);
  assert(decision.ok(), 'Manager approval failed');
  console.log('Verified quote details, delegate scope and manager decision');
  await until('approved revision', async () => (await read(rep, path)).approvalStatus === 'APPROVED');
  await call(rep, path + '/render', { format: 'HTML' });
  await call(rep, path + '/send', {});
  const link = await call(rep, 'portal/api/v1/portal/tokens', {
    entityType: 'QUOTE',
    entityId: quote.id,
    expiresInDays: 1,
  });
  const buyer = await b.newPage();
  buyer.setDefaultTimeout(45000);
  await buyer.goto(base + '/portal/' + link.data.token);
  assert(!buyer.url().includes('/login'), 'Buyer was redirected to sign-in');
  await buyer.getByPlaceholder('e.g. Jane Doe').fill('Pilot Buyer');
  await buyer.getByRole('button', { name: 'Accept Quote' }).click();
  await buyer
    .getByText(/Quote accepted by Pilot Buyer/)
    .first()
    .waitFor();
  await until('won deal', async () => (await read(rep, 'crm/deals/' + dealId)).status === 'WON');
  const list = async (name) => {
    const data = await read(finance, 'finance/' + name);
    return Array.isArray(data) ? data : (data.data ?? data.items ?? []);
  };
  const order = await until('one confirmed order', async () => {
    const rows = (await list('orders')).filter((r) => r.quoteId === quote.id);
    assert(rows.length <= 1);
    return rows[0]?.status === 'CONFIRMED' && rows[0];
  });
  const invoice = await until('one draft invoice', async () => {
    const rows = (await list('invoices')).filter((r) => r.orderId === order.id);
    assert(rows.length <= 1);
    return rows[0]?.status === 'DRAFT' && rows[0];
  });
  assert(invoice.dueDate && Math.abs(Date.parse(invoice.dueDate) - Date.now() - 30 * 86400000) < 86400000, 'Invoice did not retain NET_30');
  for (const doc of [order, invoice]) {
    assert.equal(doc.currency, 'USD');
    assert.equal(Number(doc.subtotal), 10000);
    assert.equal(Number(doc.discountAmount), 2500);
    assert.equal(Number(doc.taxAmount), 0);
    assert.equal(Number(doc.total), 7500);
  }
  const bill = finance.p;
  await bill.goto(base + '/invoices/' + invoice.id);
  const net = bill.getByText('Net before tax', { exact: true });
  await net.waitFor();
  assert.match(await net.locator('..').innerText(), /\$7,500(?:\.00)?\b/);
  for (const name of [/Generate Payment Link/i, /Submit for Clearance/i]) {
    assert(await bill.getByRole('button', { name }).isDisabled(), 'Disabled provider action exposed');
  }
  await rep.p.goto(base + '/reports');
  const won = rep.p
    .locator('main')
    .getByText(/^Won deal value/i)
    .filter({ has: rep.p.locator('strong') });
  await won.waitFor();
  assert.match(await won.innerText(), /\$7,500(?:\.00)?\b/);
  console.log('Verified original deal, approved net, tax, order, invoice and disabled providers');
  await reader.p.goto(base + '/accounts');
  await reader.p.locator('main h1').first().waitFor();
  assert.equal(await reader.p.getByRole('button', { name: 'Import', exact: true }).count(), 0);
  await rep.p.goto(base + '/contacts');
  await rep.p.getByRole('button', { name: 'Create New Contact', exact: true }).first().click();
  const consent = rep.p.getByLabel('I verified marketing consent for this address');
  await consent.waitFor();
  assert.equal(await consent.isChecked(), false);
  console.log('Verified consent starts unselected and viewer cannot start import');
  await call(admin, 'crm/custom-fields', {
    name: 'Pilot region',
    fieldType: 'text',
    required: true,
    entityType: 'deal',
  });
  await rep.p.goto(base + '/deals/new');
  await rep.p.getByLabel(/Pilot region/).waitFor();
  assert(await rep.p.getByLabel(/Pilot region/).evaluate((el) => el.required));
  const stage = rep.p
    .locator('select')
    .filter({ has: rep.p.locator('option', { hasText: 'Qualification' }) })
    .first();
  await stage.selectOption({ index: 1 });
  await rep.p.locator('input[type=date][required]').waitFor();
  assert.equal(await rep.p.getByText('Custom fields (JSON)').count(), 0);
  assert.equal(await rep.p.locator('option[value="EGP"]').count(), 1);
  console.log('Verified automatic pipeline, required stage date, EGP and tenant field');
  await admin.p.goto(base + '/settings/setup');
  await admin.p.getByRole('button', { name: 'Preview rules' }).click();
  await admin.p.getByText(/No eligible owner matched/).waitFor();
  await admin.p.getByText(/Matching quote policies/).waitFor();
  console.log('Verified setup policy preview');
};
