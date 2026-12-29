import { submitInvoice } from './clearance.js';
import Fastify from 'fastify';
import { registerInternalPortalRoutes } from '../routes/internal-portal.routes.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalBody, commerceSnapshot, commerceStep } from './whatsapp-commerce.js';

const mocks = vi.hoisted(() => ({ meter: vi.fn(), submit: vi.fn(), link: vi.fn(), crm: vi.fn() }));
vi.mock('../lib/tax-compliance/index.js', () => ({ getTaxComplianceAdapter: () => ({ submit: mocks.submit }) }));
vi.mock('../lib/payment-gateways/index.js', () => ({ getRegionalPaymentGateway: () => ({ createPaymentLink: mocks.link }) }));
vi.mock('@nexus/service-utils', async original => ({
  ...await original<typeof import('@nexus/service-utils')>(), callInternalService: mocks.crm, usageGuard: { check: mocks.meter },
}));

const phone = '+966550000001';
const tenantId = 'tenant';
const quoteId = 'quote';
const ctx = { audit: { actor: { tenantId } } };
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'true');
  for (const code of ['MOYASAR', 'ZATCA_SA_V2']) {
    vi.stubEnv('NEXUS_' + code + '_ENABLED', 'true');
    vi.stubEnv('NEXUS_' + code + '_EVIDENCE_REF', 'fixture-only');
  }
  mocks.crm.mockImplementation(({ path }) => ({
    data: path.endsWith('/contacts/contact')
      ? { id: 'contact', accountId: 'buyer', mobileE164: phone }
      : { id: 'buyer', name: 'Buyer' },
  }));
  mocks.submit.mockImplementation(({ documentUuid }) => ({
    documentUuid, status: 'CLEARED', driver: 'ZATCA_SA_V2', invoiceHash: 'signed', errors: [], simulated: false,
  }));
  mocks.link.mockImplementation(({ amount, currency }) => ({
    amount: amount.toNumber(), amountMinor: amount.times(100).toNumber(), currency, provider: 'MOYASAR', status: 'INITIATED',
    externalId: 'pay', simulated: false, paymentUrl: 'https://payment.example/pay',
  }));
});

async function fixture() {
  const quote = {
    id: quoteId, tenantId, accountId: 'buyer', quoteNumber: 'Q1', contactId: 'contact',
    approvalLevel: 0, requiredApprovalLevel: 0, status: 'SENT', sentAt: new Date('2025-01-01'),
    currency: 'SAR', subtotal: '100', taxAmount: '15', total: '115',
    lineItems: [{ productName: 'Item', quantity: 2, listPrice: 55, discountAmount: 5, unitPrice: 50, taxAmount: 15, taxPercent: 15, total: 100 }],
  };
  const order = { ...quote, id: 'order', status: 'CONFIRMED', quoteId };
  const invoice = {
    ...order, orderId: 'order', id: 'invoice', invoiceNumber: 'I1', status: 'DRAFT',
    createdAt: new Date(), dueDate: new Date('2025-05-01'), paidAmount: '0.05', withholdingAmount: '0.20', pendingChequeAmount: '1',
  };
  const entity = { id: 'seller', countryCode: 'SA', complianceDriver: 'ZATCA_SA_V2', legalName: 'Seller' };
  let row: { id: string; status: string; result: object } | null = null;
  const ledger = {
    createMany: vi.fn(({ data }) => { row ??= structuredClone({ ...data[0], id: 'ledger' }); }),
    findFirst: () => structuredClone(row), findFirstOrThrow: () => structuredClone(row),
    update: vi.fn(({ data }) => { Object.assign(row!, structuredClone(data)); }),
    updateMany: vi.fn(({ where, data }) => {
      if (!(where.OR ?? [where]).some((clause: { status: string; updatedAt?: unknown }) =>
        clause.status === row?.status && !clause.updatedAt)) return { count: 0 };
      Object.assign(row!, data);
      return { count: 1 };
    }),
  };
  const db = {
    serviceEstimate: { findFirst: vi.fn() },
    cpqTransitionLedger: ledger,
    quote: { findFirst: () => quote, findFirstOrThrow: () => quote },
    salesOrder: { findFirstOrThrow: () => order },
    legalEntity: { findFirst: () => entity, findFirstOrThrow: () => entity, update: vi.fn() },
    invoice: { findFirstOrThrow: () => invoice, update: vi.fn(), updateMany: vi.fn() },
    zatcaSubmission: { findFirst: vi.fn(), create: vi.fn() }, outboxMessage: { create: vi.fn() },
    $queryRaw: () => [{ nextSequence: 2 }], $transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  const commercial = {
    acceptQuote: vi.fn(async () => { quote.status = 'ACCEPTED'; }),
    convertQuoteToOrder: vi.fn(async () => { quote.status = 'CONVERTED'; return order; }),
  };
  const billing = {
    createInvoiceFromOrder: vi.fn(async () => invoice),
    sendInvoice: vi.fn(async () => { invoice.status = 'SENT'; return invoice; }),
  };
  const snapshot = await commerceSnapshot(db as never, tenantId, quoteId);
  const evidence = approvalBody.parse({
    senderE164: phone, approvedAt: '2025-01-02T12:00:00.000Z', messageId: 'msg-1',
    otpVerified: true, quoteHash: snapshot.quoteHash,
  });
  const step = (name: 'approve' | 'clear' | 'link', changes = {}) => commerceStep(
    db as never, commercial as never, billing as never, ctx as never, quoteId, name, { ...evidence, ...changes },
  );
  return { db, quote, invoice, commercial, billing, step, evidence, snapshot, ledger };
}

describe('WhatsApp finance checkout', () => {
  it('binds the internal finance bridge to the authenticated tenant on both routes', async () => {
    const { db, snapshot } = await fixture();
    const lookup = vi.spyOn(db.quote, 'findFirst');
    const app = Fastify({ logger: false });
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'commerce-test-token');
    const url = '/api/v1/internal/whatsapp/quotes/quote';
    const headers = { 'x-service-token': 'commerce-test-token', 'x-tenant-id': tenantId };
    try {
      await registerInternalPortalRoutes(app, db as never, {} as never);
      expect((await app.inject({ url })).statusCode).toEqual(401);
      expect((await app.inject({ method: 'POST', url: url + '/approve' })).statusCode).toEqual(401);
      expect((await app.inject({ url, headers: { 'x-service-token': 'commerce-test-token' } })).statusCode).toEqual(400);
      expect(lookup).not.toHaveBeenCalled();
      const response = await app.inject({ url, headers });
      expect(response.json()).toEqual({ success: true, data: snapshot });
      expect(lookup).toHaveBeenCalledWith({ where: { tenantId, id: quoteId, archivedAt: null, supersededById: null } });
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it('requires a linked recipient, OTP and the exact sent quote revision', async () => {
    const { db, quote, snapshot, step, evidence } = await fixture();
    expect(snapshot.recipientPhone).toEqual(phone);
    expect(approvalBody.safeParse({ ...evidence, otpVerified: false }).success).toBe(false);
    await expect(step('approve', { senderE164: '+966550000002' })).rejects.toThrow(/recipient/);
    quote.total = '200';
    await expect(step('approve')).rejects.toThrow(/revision/);
    mocks.crm.mockResolvedValueOnce({ data: { id: 'contact', accountId: 'different', mobileE164: phone } });
    await expect(commerceSnapshot(db as never, tenantId, quoteId)).rejects.toThrow(/linked customer/);
    expect(db.cpqTransitionLedger.createMany).not.toHaveBeenCalled();
  });

  it('resumes credit-blocked order conversion and invoicing without repeating acceptance', async () => {
    const { commercial, billing, step } = await fixture();
    commercial.convertQuoteToOrder.mockRejectedValueOnce(new Error('credit hold'));
    billing.createInvoiceFromOrder.mockRejectedValueOnce(new Error('invoice hold'));
    await expect(step('approve')).rejects.toThrow('credit hold');
    expect(billing.createInvoiceFromOrder).not.toHaveBeenCalled();
    await expect(step('approve')).rejects.toThrow('invoice hold');
    await expect(step('approve')).resolves.toMatchObject({ invoiceId: 'invoice' });
    expect(commercial.acceptQuote).toHaveBeenCalledTimes(1);
    expect(commercial.convertQuoteToOrder).toHaveBeenCalledTimes(2);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('blocks over-limit clearance before submission and resumes with the same invoice key', async () => {
    const { step } = await fixture();
    await step('approve');
    mocks.meter.mockRejectedValueOnce(new Error('plan limit'));
    await expect(step('clear')).rejects.toThrow('plan limit');
    expect(mocks.submit).not.toHaveBeenCalled();
    await step('clear');
    expect(mocks.meter.mock.calls).toEqual(Array(2).fill([tenantId, 'e_invoices', 'invoice']));
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  });

  it('retries simulations, records a single clearance and returns the original checkout on replay', async () => {
    const { step, ledger, evidence, db, commercial, billing } = await fixture();
    await step('approve');
    expect(ledger.findFirst()?.result).toMatchObject({ evidence });
    await expect(step('approve', { messageId: 'other' })).rejects.toThrow(/different acceptance/);
    await expect(step('link')).rejects.toThrow(/clearance/);
    mocks.submit.mockResolvedValueOnce({ status: 'CLEARED', simulated: true });
    await expect(step('clear')).rejects.toThrow(/clearance/);
    expect(db.outboxMessage.create).not.toHaveBeenCalled();
    await step('clear');
    expect(mocks.submit.mock.calls[0]![0].documentUuid).toEqual(mocks.submit.mock.calls[1]![0].documentUuid);
    mocks.link.mockResolvedValueOnce({ simulated: true });
    await expect(step('link')).rejects.toThrow(/live payment/);
    const success = await step('link');
    expect(success).toMatchObject({ status: 'CLEARED', paymentUrl: 'https://payment.example/pay' });
    await step('approve');
    await step('clear');
    expect(await step('link')).toEqual(success);
    expect(commercial.convertQuoteToOrder).toHaveBeenCalledTimes(1);
    expect(billing.createInvoiceFromOrder).toHaveBeenCalledTimes(1);
    expect(billing.sendInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.link).toHaveBeenCalledTimes(2);
    expect(mocks.link.mock.calls[1]![0].amount.toString()).toBe('113.75');
    expect(db.outboxMessage.create).toHaveBeenCalledTimes(1);
    expect(db.outboxMessage.create.mock.calls[0]![0].data.payload).toMatchObject({
      type: 'invoice.cleared', tenantId, invoiceId: 'invoice', legalEntityId: 'seller',
      dueAt: '2025-05-01T00:00:00.000Z',
      lines: [{ description: 'Item', quantity: '2', unitPrice: '55', discountAmount: '10', taxRate: '15' }],
    });
  });

  it('stops on a pre-existing tax submission and permits retry after a credentials failure', async () => {
    const { step, db } = await fixture();
    await step('approve');
    db.zatcaSubmission.findFirst.mockResolvedValueOnce({ id: 'another' });
    await expect(step('clear')).rejects.toThrow(/already has a tax submission/);
    expect(mocks.submit).not.toHaveBeenCalled();
    mocks.submit.mockRejectedValueOnce(new Error('ZATCA Phase 2 credentials not configured'));
    await expect(step('clear')).rejects.toThrow(/credentials/);
    await expect(step('clear')).resolves.toMatchObject({ status: 'CLEARED' });
  });

  it('refuses a changed invoice before making any external tax submission', async () => {
    const { step, invoice } = await fixture();
    await step('approve');
    invoice.total = '199';
    await expect(step('clear')).rejects.toThrow(/terms/);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('does not retry ambiguous external outcomes or release a link before definitive clearance', async () => {
    const { step } = await fixture();
    await step('approve');
    mocks.submit.mockResolvedValueOnce({ status: 'SUBMITTED', simulated: false, documentUuid: 'pending' });
    await expect(step('clear')).rejects.toThrow(/clearance/);
    await expect(step('clear')).rejects.toThrow(/reconciliation/);
    await expect(step('link')).rejects.toThrow(/clearance/);
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it('quarantines an ambiguous payment outcome instead of creating a second charge', async () => {
    const { step } = await fixture();
    await step('approve');
    await step('clear');
    mocks.link.mockRejectedValueOnce(new Error('timeout'));
    await expect(step('link')).rejects.toThrow(/timeout/);
    await expect(step('link')).rejects.toThrow(/reconciliation/);
    expect(mocks.link).toHaveBeenCalledTimes(1);
  });
});

it('stops an unreleased service invoice before reserving or contacting the tax provider', async () => {
  const { db, invoice } = await fixture();
  db.serviceEstimate.findFirst.mockResolvedValue({ accountId: invoice.accountId, orderId: invoice.orderId, approvedAt: null });
  await expect(submitInvoice(db as never, invoice as never, {
    tenantId, legalEntityId: 'seller', buyer: { name: 'Buyer' }, driver: 'ZATCA_SA_V2',
    invoiceType: 'STANDARD', documentUuid: 'document', correlationId: 'hold',
  })).rejects.toThrow(/independent approver/i);
  expect(db.invoice.update).not.toHaveBeenCalled();
  expect(mocks.submit).not.toHaveBeenCalled();
});

it('uses the same locked clearance for ordinary invoices, denied reservations and replay', async () => {
  const { db, invoice } = await fixture();
  const submit = () => submitInvoice(db as never, invoice as never, {
    tenantId, legalEntityId: 'seller', buyer: { name: 'Buyer' }, driver: 'ZATCA_SA_V2',
    invoiceType: 'STANDARD', documentUuid: 'document', correlationId: 'req-1',
  });
  const transaction = vi.spyOn(db, '$transaction');
  invoice.createdAt = new Date('2001-01-01T00:00:00Z');
  mocks.meter.mockRejectedValueOnce(new Error('quota'));
  await expect(submit()).rejects.toThrow('quota');
  expect(transaction).not.toHaveBeenCalled();
  expect(mocks.submit).not.toHaveBeenCalled();
  await submit();
  expect(mocks.submit).toHaveBeenCalledWith(expect.objectContaining({ issueDate: expect.not.stringMatching(/^2001/) }));
  expect(db.invoice.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ issuedAt: expect.any(Date), clearedAt: expect.any(Date), submissionState: 'CLEARED' }),
  }));
  db.zatcaSubmission.findFirst.mockResolvedValueOnce({ status: 'CLEARED', zatcaUuid: 'document' });
  await expect(submit()).resolves.toMatchObject({ replay: true, documentUuid: 'document' });
  expect(mocks.submit).toHaveBeenCalledTimes(1);
  expect(db.outboxMessage.create).toHaveBeenCalledTimes(1);
  expect(db.outboxMessage.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ eventType: 'invoice.cleared', payload: expect.objectContaining({ legalEntityId: 'seller' }) }),
  }));
});

it('blocks the next submission if committing an accepted invoice fails', async () => {
  const { db, invoice } = await fixture();
  const submit = () => submitInvoice(db as never, invoice as never, {
    tenantId, legalEntityId: 'seller', buyer: { name: 'Buyer' }, driver: 'ZATCA_SA_V2',
    invoiceType: 'STANDARD', documentUuid: 'document', correlationId: 'req-1',
  });
  db.outboxMessage.create.mockRejectedValueOnce(new Error('lost commit'));
  db.invoice.updateMany.mockImplementation(({ data }) => Object.assign(invoice, data));
  await expect(submit()).rejects.toThrow('lost commit');
  expect(invoice).toHaveProperty('submissionState', 'REVIEW');
  await expect(submit()).rejects.toThrow('Reconcile');
  expect(mocks.submit).toHaveBeenCalledTimes(1);
});
