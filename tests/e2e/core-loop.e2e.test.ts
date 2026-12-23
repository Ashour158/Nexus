/**
 * The core loop, walked once, end to end: lead -> deal -> quote -> discount
 * approval -> order -> invoice -> payment.
 *
 * This suite exists because every other test in the repository is scoped to one
 * service's surface. Each link below is a handoff BETWEEN services or between a
 * write and the event that carries it, and each assertion is written so that
 * removing that link fails with a message naming the link rather than a generic
 * "expected 1, received 0".
 *
 * THE LINKS, IN ORDER
 *   1  crm lead conversion writes account + contact + deal in one transaction
 *   2  finance quotes against the deal the conversion created
 *   3  the discount gate refuses a discount over the auto tier and opens an
 *      approval request in approval-service (real internal HTTP call)
 *   4  Finance consumes the approval event for the exact proposed revision
 *   5  a buyer opens the portal with a token, signs, and retries anonymously
 *      the accepted quote reaches crm-service's quote read model through the
 *      outbox relay and the quotes topic (crm-service.quote-projections)
 *   6  quote -> order carries the quote's money and anchors
 *   7  order -> invoice derives its totals from the order, never the client
 *   8  payment moves the invoice to PAID
 *
 * WHAT IT DOES NOT PROVE: Kafka's own delivery guarantees (the broker is
 * in-process, see support/kafkajs-inprocess.ts), row-level security (the
 * databases here are migrated, not RLS-hardened - that is
 * scripts/verify-tenant-isolation.sh), and the browser. The walk drives the
 * services' HTTP surfaces the way the web app does.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  APPROVER_ID,
  OWNER_ID,
  FINANCE_ID,
  SETUP_ADMIN_ID,
  TENANT_ID,
  bootAll,
  call,
  closeAll,
  resetDatabases,
  type BootedServices,
} from './support/harness.js';
import { inProcessBroker } from './support/kafkajs-inprocess.js';

const OWNER = OWNER_ID;
const APPROVER = APPROVER_ID;

let services: BootedServices;

/** Runs one relay pass over finance-service's outbox, exactly as outbox-relay does. */
async function drainFinanceOutbox(): Promise<number> {
  const { OutboxRelay } = await import('../../services/outbox-relay/src/relay.js');
  const { getKafkaClient } = await import('../../packages/kafka/dist/index.js');
  const silent = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    fatal: () => undefined,
    trace: () => undefined,
    child: () => silent,
  } as any;
  const relay = new OutboxRelay({
    producer: getKafkaClient().producer() as any,
    services: [{ name: 'finance-service', prisma: services.clients.finance }],
    log: silent,
    pollIntervalMs: 1_000,
    batchSize: 200,
    maxRetries: 2,
    dlqEnabled: false,
    skipProducerConnect: true,
  });
  const before = await services.clients.finance.outboxMessage.count({
    where: { status: 'PENDING' },
  });
  // pollService is the relay's own single-pass body; start() only wraps it in a
  // timer, and a timer would make this suite sleep to find out what happened.
  await (relay as unknown as { pollService: (svc: unknown) => Promise<void> }).pollService({
    name: 'finance-service',
    prisma: services.clients.finance,
  });
  return before;
}

let productSequence = 0;

async function createProduct(): Promise<string> {
  productSequence += 1;
  const res = await call(services.finance, 'POST', '/api/v1/products', {
    sub: FINANCE_ID,
    body: {
      sku: `NEXUS-PLATFORM-ANNUAL-${productSequence}`,
      name: 'Nexus Platform (annual)',
      type: 'SERVICE',
      currency: 'USD',
      listPrice: 1000,
      billingType: 'RECURRING',
      billingPeriod: 'ANNUAL',
    },
  });
  expect(res.status, `product create failed: ${JSON.stringify(res.body)}`).toBe(201);
  return res.body.data.id;
}

async function expectLockedQuote(quoteId: string, status: 'PENDING_APPROVAL' | 'REJECTED', discount: number) {
  const base = '/api/v1/quotes/' + quoteId;
  const read = await call(services.finance, 'GET', base);
  expect(read.status).toBe(200);
  expect(read.body.data).toMatchObject({
    status, approvalRequired: true, approvalStatus: status === 'REJECTED' ? 'REJECTED' : 'PENDING',
  });
  expect(Number(read.body.data.discountAmount)).toBe(discount);
  for (const action of ['approve', 'send', 'accept', 'convert-order']) {
    const result = await call(services.finance, 'POST', base + '/' + action, { body: {}, sub: FINANCE_ID });
    expect(result.status, 'LINK quote->approval: ' + status + ' must block ' + action + ' ' + JSON.stringify(result.body)).toBe(422);
  }
  expect(await services.clients.finance.salesOrder.count({ where: { tenantId: TENANT_ID, quoteId } })).toBe(0);
  expect(await services.clients.finance.outboxMessage.count({
    where: { tenantId: TENANT_ID, aggregateId: quoteId, eventType: { in: ['quote.sent', 'quote.accepted', 'quote.approved'] } },
  })).toBe(0);
  return read.body.data;
}

beforeAll(async () => {
  services = await bootAll();
  await resetDatabases(services);
  inProcessBroker.reset();
  const policy = await call(services.approval, 'POST', '/api/v1/approval/policies', {
    sub: SETUP_ADMIN_ID,
    body: {
      name: 'Discount over 15%', module: 'quote', conditions: {},
      steps: [{ approverId: APPROVER, approverType: 'USER', order: 0 }],
    },
  });
  expect(policy.status, JSON.stringify(policy.body)).toBe(201);
}, 180_000);

afterAll(async () => {
  await closeAll(services);
}, 60_000);

it('walks lead -> deal -> quote -> discount approval -> order -> invoice -> payment', async () => {
  // ── LINK 1: crm lead conversion ────────────────────────────────────────────
  const denied = await call(services.crm, 'POST', '/api/v1/pipelines', {
    body: { name: 'Unauthorized pipeline', currency: 'USD', stages: [{ name: 'Draft', order: 0 }] },
  });
  expect(denied.status).toBe(403);
  const pipeline = await call(services.crm, 'POST', '/api/v1/pipelines', {
    sub: SETUP_ADMIN_ID,
    body: {
      name: 'Core Loop',
      currency: 'USD',
      stages: [{ name: 'Qualification', order: 0, probability: 20 }],
    },
  });
  expect(pipeline.status, `pipeline create failed: ${JSON.stringify(pipeline.body)}`).toBe(201);
  const pipelineId = pipeline.body.data.id;
  const stageId = pipeline.body.data.stages[0].id;

  const lead = await call(services.crm, 'POST', '/api/v1/leads', {
    body: {
      firstName: 'Mona', gdprConsent: true,
      lastName: 'Hassan',
      ownerId: OWNER,
      email: 'mona.hassan@example.com',
      company: 'Delta Industrial',
      source: 'MANUAL',
      rating: 'HOT',
    },
  });
  expect(lead.status, `lead create failed: ${JSON.stringify(lead.body)}`).toBe(201);

  const conversion = await call(services.crm, 'POST', `/api/v1/leads/${lead.body.data.id}/convert`, {
    body: {
      createDeal: true,
      dealName: 'Delta Industrial - Platform',
      dealAmount: 40000,
      pipelineId,
      stageId,
    },
  });
  expect(
    conversion.status,
    `LINK lead->deal: conversion failed (${conversion.status}): ${JSON.stringify(conversion.body)}`
  ).toBe(200);
  const accountId: string = conversion.body.data.account.id;
  const dealId: string = conversion.body.data.deal.id;
  expect(
    dealId,
    'LINK lead->deal: the conversion returned no deal, so there is nothing for a quote to hang on'
  ).toBeTruthy();

  // The deal must be readable back through the API, not only returned by the
  // conversion response.
  const deal = await call(services.crm, 'GET', `/api/v1/deals/${dealId}`);
  expect(deal.status, `LINK lead->deal: deal ${dealId} is not readable after conversion`).toBe(200);
  expect(Number(deal.body.data.amount)).toBe(40000);

  // ── LINK 2: finance quotes against that deal ───────────────────────────────
  const productId = await createProduct();
  const quote = await call(services.finance, 'POST', '/api/v1/quotes', {
    body: {
      dealId,
      accountId,
      ownerId: OWNER,
      contactId: conversion.body.data.contact.id,
      name: 'Delta Industrial - Platform quote',
      currency: 'USD',
      items: [{ productId, quantity: 10 }],
    },
  });
  expect(
    quote.status,
    `LINK deal->quote: quote create failed (${quote.status}): ${JSON.stringify(quote.body)}`
  ).toBe(201);
  const createdQuote = quote.body.data.quote ?? quote.body.data;
  const quoteId: string = createdQuote.id;
  expect(createdQuote.dealId, 'LINK deal->quote: quote is not anchored to the converted deal').toBe(
    dealId
  );
  expect(Number(createdQuote.total)).toBeGreaterThan(0);
  expect(Number(createdQuote.subtotal)).toBeGreaterThan(0);

  // ── LINK 3: the discount gate ──────────────────────────────────────────────
  const gated = await call(services.finance, 'PATCH', `/api/v1/quotes/${quoteId}`, {
    body: { discountAmount: 2500, subtotal: 100000 },
  });
  expect(
    gated.status,
    `LINK quote->approval: a 25% discount was not gated (${gated.status}): ${JSON.stringify(gated.body)}`
  ).toBe(202);
  const approvalRequestId: string = gated.body.meta?.approvalRequestId ?? gated.body.data?.requestId;
  expect(
    approvalRequestId,
    `LINK quote->approval: the gate blocked the discount but named no approval request, so no approver can act ` +
      `(the gate answered ${gated.status}: ${JSON.stringify(gated.body)})`
  ).toBeTruthy();

  const approvalRow = await services.clients.approval.approvalRequest.findFirst({
    where: { id: approvalRequestId, tenantId: TENANT_ID },
  });
  expect(
    approvalRow,
    `LINK quote->approval: finance blocked the discount with request ${approvalRequestId}, but approval-service has no such row`
  ).toBeTruthy();
  expect(approvalRow.status).toBe('PENDING');
  expect(approvalRow.recordId).toBe(quoteId);

  // Finance stores a visible proposed revision. Only the matching final
  // decision can release it, and the earlier priced snapshot stays immutable.
  const proposal = await expectLockedQuote(quoteId, 'PENDING_APPROVAL', 2500);
  expect(proposal.version).toBe(createdQuote.version + 1);
  expect(proposal.contactId).toBe(conversion.body.data.contact.id);
  expect(proposal.pricingBreakdown).toMatchObject({ approvalRequestId, approvalVersion: proposal.version });
  expect(approvalRow.data).toMatchObject({ quoteVersion: proposal.version, discountPercent: 25 });
  expect(Number(proposal.subtotal)).toBe(10000);
  expect(Number(proposal.total)).toBe(7500 + Number(proposal.taxAmount));
  const original = await services.clients.finance.quoteRevision.findFirstOrThrow({
    where: { tenantId: TENANT_ID, quoteId, version: createdQuote.version },
  });
  expect(Number(original.snapshot.discountAmount)).toBe(Number(createdQuote.discountAmount));
  expect(inProcessBroker.groupsFor('nexus.automation.workflows')).toContain('finance-service.approval');

  // ── LINK 4: the decision releases the gate ─────────────────────────────────
  const decision = await call(
    services.approval,
    'POST',
    `/api/v1/approval/requests/${approvalRequestId}/approve`,
    { body: { comment: 'Within policy for a strategic account' }, sub: APPROVER }
  );
  expect(
    decision.status,
    `LINK approval->quote: the approver's decision was refused (${decision.status}): ${JSON.stringify(decision.body)}`
  ).toBe(200);
  expect(decision.body.data.status).toBe('APPROVED');

  const released = await call(services.finance, 'GET', '/api/v1/quotes/' + quoteId);
  expect(released.status).toBe(200);
  expect(released.body.data, 'LINK approval->quote: the decision must release only the proposed revision').toMatchObject({
    status: 'APPROVED', approvalStatus: 'APPROVED', version: proposal.version + 1, approvedById: APPROVER,
    pricingBreakdown: { approvedDecision: { requestId: approvalRequestId, version: proposal.version, approvedById: APPROVER } },
  });
  expect(Number(released.body.data.discountAmount)).toBe(2500);
  expect(Number(released.body.data.total)).toBe(Number(proposal.total));
  expect(released.body.data.lineItems).toEqual(proposal.lineItems);

  // ── LINK 5: the accepted quote reaches crm's read model ────────────────────
  // Sending requires a rendered customer package (a real product rule), so the
  // walk renders one the way the quote screen does before sending.
  const rendered = await call(services.finance, 'POST', `/api/v1/quotes/${quoteId}/render`, {
    body: { format: 'HTML' },
  });
  expect(
    rendered.status,
    `quote render failed (${rendered.status}): ${JSON.stringify(rendered.body)}`
  ).toBe(201);

  const sent = await call(services.finance, 'POST', `/api/v1/quotes/${quoteId}/send`, { body: {} });
  expect(sent.status, `quote send failed (${sent.status}): ${JSON.stringify(sent.body)}`).toBe(200);

  const unrelated = await call(services.portal, 'POST', '/api/v1/portal/tokens', {
    sub: 'clh3q2x0b0004abcdefghijk5', body: { entityType: 'QUOTE', entityId: quoteId },
  });
  expect([403, 404, 422], 'Another rep cannot share a colleague’s quote').toContain(unrelated.status);
  const share = await call(services.portal, 'POST', '/api/v1/portal/tokens', {
    body: { entityType: 'QUOTE', entityId: quoteId },
  });
  expect(share.status, 'AE must be able to share their sent quote: ' + JSON.stringify(share.body.error)).toBe(201);
  const token = share.body.data.token;
  expect(token).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  // Buyer has the link alone. No call() helper here: it injects an employee JWT.
  const link = '/portal/' + token;
  const invalid = await services.portal.app.inject({ method: 'GET', url: link + 'x' });
  expect(invalid.statusCode).toBe(404);
  const view = await services.portal.app.inject({ method: 'GET', url: link });
  expect(view.statusCode, 'Anonymous buyer must see the sent version').toBe(200);
  const buyerQuote = view.json().data.entityData;
  expect(buyerQuote.id).toBe(quoteId);
  expect(buyerQuote).not.toHaveProperty('marginTotal');
  const stale = await services.portal.app.inject({
    method: 'POST', url: link + '/accept', payload: { version: buyerQuote.version + 1 },
  });
  expect(stale.statusCode, 'A different quote revision must not be accepted').toBe(409);
  const accepted = await services.portal.app.inject({
    method: 'POST', url: link + '/accept',
    payload: { version: buyerQuote.version, signerName: 'Pilot Buyer', signerTitle: 'Purchasing' },
  });
  expect(accepted.statusCode, 'Portal acceptance failed: ' + accepted.payload).toBe(200);
  expect(accepted.json().data.accepted).toBe(true);
  const duplicate = await services.portal.app.inject({
    method: 'POST', url: link + '/accept',
    payload: { version: buyerQuote.version, signerName: 'Replacement' },
  });
  expect(duplicate.statusCode).toBe(200);
  const signatures = await services.portal.prisma.portalAuditLog.findMany({
    where: { tenantId: TENANT_ID, token, entityId: quoteId, action: 'accepted' },
    select: { attestation: true },
  });
  // A duplicate acceptance must preserve both the original buyer and the exact
  // commercial receipt. This synthetic workspace has no configured issuer.
  expect(signatures).toEqual([{ attestation: {
    signerName: 'Pilot Buyer', signerTitle: 'Purchasing',
    receipt: { currency: 'USD', quoteNumber: createdQuote.quoteNumber, sellerName: null, total: 7500 },
  } }]);
  const acceptedQuote = await services.clients.finance.quote.findFirstOrThrow({ where: { tenantId: TENANT_ID, id: quoteId } });
  expect(acceptedQuote.status).toBe('ACCEPTED');

  expect(
    inProcessBroker.groupsFor('nexus.finance.quotes'),
    'LINK quote.accepted->crm read model: no consumer group subscribes to nexus.finance.quotes'
  ).toContain('crm-service.quote-projections');

  await drainFinanceOutbox();
  const projected = await services.clients.crm.quoteProjection.findFirst({
    where: { tenantId: TENANT_ID, quoteId },
  });
  expect(
    projected,
    `LINK quote.accepted->crm read model: quote ${quoteId} was accepted and published, but crm-service has no QuoteProjection for it ` +
      `(published on nexus.finance.quotes: ${inProcessBroker
        .published('nexus.finance.quotes')
        .map((e) => e.type)
        .join(', ')})`
  ).toBeTruthy();
  expect(
    projected.status,
    'LINK quote.accepted->crm read model: the projection exists but does not show the accepted status'
  ).toBe('ACCEPTED');
  expect(projected.dealId).toBe(dealId);

  // ── LINK 6: quote -> order ─────────────────────────────────────────────────
  const order = await call(services.finance, 'POST', `/api/v1/quotes/${quoteId}/convert-order`, {
    sub: FINANCE_ID,
    body: {},
  });
  expect(
    order.status,
    `LINK quote->order: conversion failed (${order.status}): ${JSON.stringify(order.body)}`
  ).toBe(201);
  const orderId: string = order.body.data.id;
  expect(
    order.body.data.quoteId,
    'LINK quote->order: the order does not point back at the quote it was converted from'
  ).toBe(quoteId);
  expect(Number(order.body.data.total), 'LINK quote->order: the order lost the quote money').toBe(
    Number(released.body.data.total)
  );
  expect(order.body.data.dealId, 'LINK quote->order: the order lost the deal anchor').toBe(dealId);

  // ── LINK 7: order -> invoice ───────────────────────────────────────────────
  const invoice = await call(services.finance, 'POST', `/api/v1/orders/${orderId}/invoice`, {
    sub: FINANCE_ID,
    body: {},
  });
  expect(
    invoice.status,
    `LINK order->invoice: invoicing the order failed (${invoice.status}): ${JSON.stringify(invoice.body)}`
  ).toBe(201);
  const invoiceId: string = invoice.body.data.id;
  expect(
    invoice.body.data.orderId,
    'LINK order->invoice: the invoice does not point back at the order it bills'
  ).toBe(orderId);
  expect(
    Number(invoice.body.data.total),
    'LINK order->invoice: the invoice total does not match the order total'
  ).toBe(Number(order.body.data.total));
  expect(invoice.body.data.status).toBe('DRAFT');

  // ── LINK 8: payment ────────────────────────────────────────────────────────
  const issued = await call(services.finance, 'POST', `/api/v1/invoices/${invoiceId}/send`, { sub: FINANCE_ID, body: {} });
  expect(issued.status, JSON.stringify(issued.body)).toBe(200);
  expect(issued.body.data.status).toBe('SENT');
  const total = Number(invoice.body.data.total);
  const payment = await call(services.finance, 'POST', `/api/v1/invoices/${invoiceId}/payments`, {
    sub: FINANCE_ID,
    body: {
      amount: total,
      currency: 'USD',
      method: 'BANK_TRANSFER',
      reference: 'E2E-PAYMENT-1',
    },
  });
  expect(
    payment.status,
    `LINK invoice->payment: recording the payment failed (${payment.status}): ${JSON.stringify(payment.body)}`
  ).toBe(201);

  const paidInvoice = await call(services.finance, 'GET', `/api/v1/invoices/${invoiceId}`, { sub: FINANCE_ID });
  expect(
    paidInvoice.body.data.status,
    `LINK invoice->payment: invoice ${paidInvoice.body.data.invoiceNumber} still reads ${paidInvoice.body.data.status} ` +
      `after a payment of ${total.toFixed(2)} was recorded`
  ).toBe('PAID');
  expect(Number(paidInvoice.body.data.paidAmount)).toBe(total);

  // The money event that downstream readers key off must exist too: a paid
  // invoice that publishes nothing is a silent break for reporting and dunning.
  // Since #176 that event is written to finance-service's outbox INSIDE the
  // transaction that marks the invoice paid (invoices.service.ts:566-580), not
  // published straight through the producer after the commit, so the walk drains
  // the outbox exactly as outbox-relay does and then reads the broker. That also
  // makes the assertion cover the transactional-outbox link itself: the row and
  // the event commit together or neither does.
  await drainFinanceOutbox();
  const paymentEvents = inProcessBroker
    .published('nexus.finance.payments')
    .map((event) => event.type);
  expect(
    paymentEvents,
    'LINK invoice->payment: the invoice reached PAID but no invoice.paid event was published after the outbox was drained'
  ).toContain('invoice.paid');
});

it('retains the rejected proposal as evidence and blocks commercial use', async () => {
  const productId = await createProduct();

  const pipeline = await call(services.crm, 'POST', '/api/v1/pipelines', {
    sub: SETUP_ADMIN_ID,
    body: { name: 'Rejection path', currency: 'USD', stages: [{ name: 'Qualification', order: 0 }] },
  });
  expect(pipeline.status, JSON.stringify(pipeline.body)).toBe(201);
  const pipelineId = pipeline.body.data.id;
  const stageId = pipeline.body.data.stages[0].id;
  const lead = await call(services.crm, 'POST', '/api/v1/leads', {
    body: { firstName: 'Omar', gdprConsent: true, lastName: 'Fahmy', ownerId: OWNER, company: 'Nile Textiles' },
  });
  const conversion = await call(services.crm, 'POST', `/api/v1/leads/${lead.body.data.id}/convert`, {
    body: { createDeal: true, dealName: 'Nile Textiles - Platform', pipelineId, stageId },
  });
  expect(conversion.status).toBe(200);

  const quote = await call(services.finance, 'POST', '/api/v1/quotes', {
    body: {
      dealId: conversion.body.data.deal.id,
      accountId: conversion.body.data.account.id,
      ownerId: OWNER,
      contactId: conversion.body.data.contact.id,
      name: 'Nile Textiles - Platform quote',
      currency: 'USD',
      items: [{ productId, quantity: 4 }],
    },
  });
  expect(quote.status).toBe(201);
  const quoteId = quote.body.data.quote?.id ?? quote.body.data.id;

  const gated = await call(services.finance, 'PATCH', `/api/v1/quotes/${quoteId}`, {
    body: { discountAmount: 1200 },
  });
  expect(gated.status).toBe(202);
  const requestId = gated.body.meta?.approvalRequestId ?? gated.body.data?.requestId;

  expect(requestId).toBeTruthy();
  const proposal = await expectLockedQuote(quoteId, 'PENDING_APPROVAL', 1200);
  expect(proposal.pricingBreakdown).toMatchObject({ approvalRequestId: requestId, approvalVersion: proposal.version });
  const rejected = await call(
    services.approval,
    'POST',
    `/api/v1/approval/requests/${requestId}/reject`,
    { body: { comment: 'Margin too thin' }, sub: APPROVER }
  );
  expect(
    rejected.status,
    `the approver's rejection was refused (${rejected.status}): ${JSON.stringify(rejected.body)}`
  ).toBe(200);
  expect(rejected.body.data.status).toBe('REJECTED');

  const denied = await expectLockedQuote(quoteId, 'REJECTED', 1200);
  expect(denied).toMatchObject({
    version: proposal.version + 1, rejectionReason: 'Margin too thin',
    pricingBreakdown: { approvalRequestId: requestId, approvalVersion: proposal.version },
  });
  expect(denied.lineItems).toEqual(proposal.lineItems);
  const retry = await call(services.finance, 'PATCH', '/api/v1/quotes/' + quoteId, { body: { discountAmount: 1200 } });
  expect(retry.status, 'LINK approval->quote: rejected prices cannot be replayed').toBe(422);
  expect(await services.clients.finance.quote.findFirstOrThrow({ where: { id: quoteId, tenantId: TENANT_ID } }))
    .toMatchObject({ status: 'REJECTED', version: denied.version });
});
