// Isolated pilot only. No SQL edits, external addresses, injected grants or approval policies.
const assert = require('node:assert/strict');
module.exports = async function walk({ actors, b, base, id }) {
  assert.match(base, /^http:\/\/(?:127\.0\.0\.1:\d+|localhost:3100)$/);
  const {
    SUPER_ADMIN: admin,
    SALES_REP: rep,
    SALES_MANAGER: manager,
    FINANCE: finance,
    READ_ONLY: reader,
  } = actors;
  const call = async (actor, path, body, method = body ? 'POST' : 'GET', expected) => {
    const cookies = await actor.p.context().cookies(base);
    const response = await actor.p.request.fetch(base + '/bff/' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + actor.token, Origin: base,
        'x-csrf-token': cookies.find(cookie => cookie.name === 'csrf_token_client')?.value ?? '',
      },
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
  await call(admin, 'finance/tax-rates/legal-entities', {
    code: 'PILOT', legalName: 'Pilot Seller', taxRegistrationNo: 'TEST-001',
    countryCode: 'US', baseCurrency: 'USD', complianceDriver: 'NONE', isDefault: true,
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
  const netLabel = await dialog.getByText('Requested net before tax', { exact: true }).count()
    ? 'Requested net before tax' : 'Amount';
  assert.equal(Number(await metric(netLabel)), 7500);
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
  // Only synthetic in-app ledger entries. No external gateway or buyer email.
  const invoicePath = 'finance/invoices/' + invoice.id;
  const paymentPath = invoicePath + '/payments';
  await call(finance, invoicePath + '/send', {});
  // Exercise the issued CPQ line, including the approved discount, before collection.
  const creditPath = invoicePath + '/credits';
  const credit = { lineIndex: 0, reason: 'Disputed annual service', reference: 'pilot-credit-' + id };
  await call(reader, creditPath, credit, 'POST', 403);
  const correction = (await call(finance, creditPath, credit, 'POST', 201)).data.entry;
  assert.equal(Number(correction.amount), 7500);
  assert.equal(Number(correction.taxAmount), 0);
  const duplicate = (await call(finance, creditPath, credit, 'POST', 200)).data;
  assert.equal(duplicate.replayed, true);
  assert.equal(duplicate.entry.id, correction.id);
  await call(finance, creditPath, { ...credit, reason: 'Conflicting correction' }, 'POST', 409);
  const credited = await read(finance, invoicePath);
  assert.equal(Number(credited.outstandingAmount), 0);
  assert.equal(Number(credited.creditedAmount), 7500);
  assert.equal((await read(finance, paymentPath)).length, 0);
  const reversal = { reversalOf: correction.id, reason: 'Buyer confirmed service', reference: 'pilot-reversal-' + id };
  const adjustment = (await call(finance, creditPath, reversal, 'POST', 201)).data.entry;
  assert.equal(Number(adjustment.amount), -7500);
  assert.equal(adjustment.reversalOf, correction.id);
  assert.equal((await call(finance, creditPath, reversal, 'POST', 200)).data.entry.id, adjustment.id);
  await call(finance, creditPath, { ...reversal, reference: 'pilot-extra-' + id }, 'POST', 422);
  const history = await read(finance, creditPath);
  assert.equal(history.length, 2);
  assert.equal(history.reduce((sum, entry) => sum + Number(entry.amount), 0), 0);
  const reinstated = await read(finance, invoicePath);
  assert.equal(reinstated.status, 'SENT');
  assert.equal(Number(reinstated.outstandingAmount), 7500);
  assert.equal(Number(reinstated.creditedAmount), 0);
  assert.equal(reinstated.paidAt, null);
  console.log('Verified discounted line credit, reversal, duplicate protection and restored receivable');
  const deposit = { amount: 2500, currency: 'USD', method: 'BANK_TRANSFER', reference: 'pilot-deposit-' + id };
  await call(reader, paymentPath, deposit, 'POST', 403);
  await bill.reload();
  await bill.getByRole('button',{name:'Record Payment',exact:true}).click();
  await bill.getByLabel('Payment amount').fill('2500');
  await bill.getByLabel('Payment reference').fill(deposit.reference);
  // Let the server commit, then deliberately lose the acknowledgement.
  const paymentUrl = base + '/bff/' + paymentPath;
  let committed;
  const drop = async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    committed = response.status();
    await route.abort('failed');
  };
  await bill.route(paymentUrl, drop);
  await Promise.all([
    bill.waitForEvent('requestfailed', request => request.url() === paymentUrl && request.method() === 'POST'),
    bill.getByRole('button',{name:'Save payment',exact:true}).click(),
  ]);
  await bill.unroute(paymentUrl, drop);
  assert.equal(committed,201);
  await bill.reload();
  await bill.getByRole('button',{name:'Acknowledge receipt'}).click();
  const receipts = await read(finance, paymentPath);
  assert.equal(receipts.length,1);
  const receipt = {data:receipts[0]};
  console.log('Verified lost payment acknowledgement and ledger recovery after reload');
  const replay = await call(finance, paymentPath, deposit, 'POST', 200);
  assert.equal(replay.data.id, receipt.data.id);
  assert.equal(replay.data.replayed, true);
  await call(finance, paymentPath, { ...deposit, amount: 2400 }, 'POST', 409);
  const partial = await read(finance, invoicePath);
  assert.equal(partial.status, 'PARTIAL');
  assert.equal(Number(partial.outstandingAmount), 5000);
  await call(finance, paymentPath, { ...deposit, amount: 5001, reference: 'pilot-over-' + id }, 'POST', 422);
  await call(finance, paymentPath, { ...deposit, amount: 5000, reference: 'pilot-balance-' + id }, 'POST', 201);
  const paid = await read(finance, invoicePath);
  await call(finance, invoicePath + '/void', {}, 'POST', 422);
  assert.equal((await read(finance, invoicePath)).status, 'PAID');
  assert.equal(paid.status, 'PAID');
  assert.equal(Number(paid.paidAmount), 7500);
  assert.equal(Number(paid.outstandingAmount), 0);
  const payments = await read(finance, paymentPath);
  assert.equal(payments.length, 2);
  assert.equal(payments.reduce((sum, p) => sum + Number(p.amount), 0), Number(paid.paidAmount));
  console.log('Verified partial collection, replay, refused overpayment and reconciled balance');
  await reader.p.goto(base + '/accounts');
  await reader.p.locator('main h1').first().waitFor();
  assert.equal(await reader.p.getByRole('button', { name: 'Import', exact: true }).count(), 0);
  await rep.p.goto(base + '/contacts');
  await rep.p.getByRole('button', { name: 'Create New Contact', exact: true }).first().click();
  const consent = rep.p.getByRole('checkbox', { name: 'Consent confirmed', exact: true });
  await consent.waitFor();
  assert.equal(await consent.isChecked(), false);
  console.log('Verified consent starts unselected and viewer cannot start import');
  const { data: region } = await call(admin, 'crm/custom-fields', {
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
  // Keep the same workspace so the required field applies to the next deal.
  assert(region.apiKey);
  const nextDeal = {
    ownerId: self, accountId: converted.account.id, pipelineId: pipeline.id, stageId: stages[0].id,
    name: 'Clinic annual subscription ' + id, amount: 1000, currency: 'USD',
    expectedCloseDate: new Date(Date.now() + 10 * 86400000).toISOString(),
  };
  const missing = await call(rep, 'crm/deals', nextDeal, 'POST', 422);
  assert.equal(missing.error?.code ?? missing.code, 'VALIDATION_ERROR');
  const { data: governed } = await call(rep, 'crm/deals', {
    ...nextDeal, customFields: { [region.apiKey]: 'Cairo' },
  });
  assert.equal((await read(rep, 'crm/deals/' + governed.id)).customFields[region.apiKey], 'Cairo');
  const { data: rfq } = await call(rep, 'finance/rfqs', {
    title: 'Annual support request', dealId: governed.id, accountId: nextDeal.accountId, currency: 'USD',
    lineItems: [{ productId: product.id, quantity: 1, unitPrice: 1000, listPrice: 1000 }],
  });
  assert(rfq.id);
  const saved = await read(rep, 'finance/rfqs/' + rfq.id);
  assert.equal(saved.dealId, governed.id);
  assert.equal(saved.accountId, nextDeal.accountId);
  console.log('Verified required custom field enforcement and RFQ after the first sale');
  await admin.p.goto(base + '/settings/setup');
  await admin.p.getByRole('button', { name: 'Preview rules' }).click();
  await admin.p.getByText(/No eligible owner matched/).waitFor();
  await admin.p.getByText(/Matching quote policies/).waitFor();
  await admin.p.getByRole('link',{name:'Review unassigned leads'}).waitFor();
  await call(admin, 'crm/assignment-rules', {module:'lead', name:'Pilot fallback', strategy:'ROUND_ROBIN', assigneePool:[self], isActive:true});
  assert.equal((await read(admin,'crm/assignment-rules?preview=lead&industry=Healthcare&country=Egypt')).owner,self);
  await admin.p.getByRole('button', { name: 'Preview rules' }).click();
  await admin.p.getByText(/Proposed owner/).waitFor();
  const routed = (await call(admin,'crm/leads',{
    firstName:'Routed',lastName:'Pilot',company:'Fallback test',email:'route'+id+'@example.test',
    source:'MANUAL',assignmentMode:'auto',gdprConsent:true,
  })).data;
  assert.equal(routed.ownerId,self);
  assert.equal((await read(rep,'crm/leads/'+routed.id)).ownerId,self);
  console.log('Verified setup policy preview, unassigned queue and eligible fallback');
  return {
    'deals/[id]': dealId, 'products/[id]': product.id, 'invoices/[id]': invoice.id, 'orders/[id]': order.id,
    'quotes/[id]': quote.id, 'rfqs/[id]': rfq.id,
  };
};
