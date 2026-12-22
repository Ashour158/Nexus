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
      firstName: 'Pilot',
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
  await call(manager, approve, { comment: 'Approved after review' });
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
  await until('one draft invoice', async () => {
    const rows = (await list('invoices')).filter((r) => r.orderId === order.id);
    assert(rows.length <= 1);
    return rows[0]?.status === 'DRAFT';
  });
};
