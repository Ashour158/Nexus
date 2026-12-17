import Fastify from 'fastify';
import { registerSyncRoutes } from '../routes/sync.routes.js';
import { describe, expect, it, vi } from 'vitest';
import { calculateAging, destination, document, MappingError, type ErpAdapter } from './contracts.js';
import { adapter, createLedger, retry } from './sync.js';
import type { IntegrationPrisma } from '../prisma.js';

const config = destination.parse({
  provider: 'odoo', tenantId: 'a', legalEntityId: 'legal', origin: 'https://example.invalid', currency: 'EGP',
  apiKey: 'technical-token', uid: 5, database: 'books', companyId: 12, currencyId: 4,
  taxIds: { '14': 18 }, withholdingTaxIds: { '1': 42 },
});
const invoice = document.parse({
  invoiceNumber: 'INV1', invoiceId: 'inv', accountId: 'acct', currency: 'EGP', clearanceUuid: 'tax-uuid',
  issuedAt: '2026-01-01T00:00:00Z', withholdingTaxAmount: '1.00',
  lines: [{ description: 'Service', quantity: '2', unitPrice: '50.00', taxRate: '14' }],
});
const http = (...bodies: unknown[]) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
  new Response(JSON.stringify(bodies.shift())));
const page = (...data: unknown[]) => ({ data, pagination: { page_count: 1 } });
const rest = { ...config, provider: 'daftra' as const, methods: { bank: 'BANK_TRANSFER' as const }, settledStatus: 1 };
const today = new Date('2026-04-10T10:00:00Z');

describe('ERP contracts', () => {
  it('rejects unimplemented connectors, invalid clearance and unsafe endpoint configuration', () => {
    expect(() => adapter({ ...config, provider: 'other' as never }, fetch)).toThrow('CONNECTOR_NOT_IMPLEMENTED');
    expect(() => document.parse({ ...invoice, clearanceUuid: '' })).toThrow();
    expect(() => destination.parse({ ...config, origin: 'http://example.invalid' })).toThrow();
  });
  it('rolls up open AR in exact decimals without including amounts due today in arrears', () => {
    const rows = ['0.1','0.2'].map((amount, i) => ({ amount, currency: 'EGP', issued: '2026-01-01', due: i ? '2026-04-10' : '2026-04-09' }));
    expect(calculateAging(rows, 'EGP', today.toISOString())).toEqual({
      externalOpenArBalance: '0.3', overdueAmount: '0.1', oldestOpenInvoiceDate: '2026-01-01',
    });
    expect(() => calculateAging(rows, 'USD', today.toISOString())).toThrow('currency');
  });
  it('recovers a lost Odoo create response by lookup before retry and preserves taxes', async () => {
    const fetcher = http({ result: [] }, { result: 123 }, { result: [{ id: 123 }] });
    const driver = adapter(config, fetcher);
    expect(await driver.pushInvoice(invoice, '88', 'key')).toBe('123');
    expect(await driver.pushInvoice(invoice, '88', 'key')).toBe('123');
    expect(fetcher).toHaveBeenCalledTimes(3);
    const args = JSON.parse(String(fetcher.mock.calls[1][1]?.body)).params.args;
    expect(args.slice(3, 5)).toEqual(['account.move', 'create']);
    expect(args[5][0].invoice_line_ids[0][2]).toMatchObject({ price_unit: '50.00', tax_ids: [[6, 0, [18, 42]]] });
  });
  it('uses the applied Odoo partial, excluding pending bank reconciliation and credit notes', async () => {
    const part = { amount: '4.08', date: '2026-01-02' };
    const fetcher = http({ result: [{ id: 2, state: 'posted', currency_id: [4,'EGP'], invoice_payments_widget: { content: [
      { ...part, partial_id: 4, account_payment_id: 42 }, { ...part, partial_id: 5, account_payment_id: 43 },
      { ...part, partial_id: 6, account_payment_id: false },
    ] } }] }, { result: [
      { id: 42, state: 'paid', payment_method_line_id: [1,'Cheque'] }, { id: 43, state: 'posted', is_matched: false },
    ] });
    expect(await adapter(config, fetcher).pullPayments(invoice, '2')).toEqual([expect.objectContaining({ amount: '4.08', method: 'CHEQUE', externalId: '4' })]);
  });
  it('links a Daftra credit to the ERP invoice and accepts only settled matching payments', async () => {
    const payment = { id: 39, invoice_id: 9, payment_method: 'bank', status: 1, processed: true, amount: '10.12', currency_code: 'EGP', date: '2026-03-11 00:00:00' };
    const fetcher = http(page(), { id: 40 }, page({ InvoicePayment: payment },
      { InvoicePayment: { ...payment, status: 0 } }, { InvoicePayment: { ...payment, invoice_id: 10 } }));
    const driver = adapter(rest, fetcher);
    expect(await driver.pushCreditNote(invoice, '7', 'key', '9')).toBe('40');
    expect(fetcher.mock.calls[1][0]).toBe(config.origin + '/api2/credit_notes.json');
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toMatchObject({ Invoice: { subscription_id: '9', client_id: '7' } });
    expect(await driver.pullPayments(invoice, '9')).toEqual([expect.objectContaining({ amount: '10.12', invoiceId: 'inv' })]);
  });
  it('stops on permanent mapping errors and backs off transient errors', () => {
    expect(retry(2, new Error(), today).nextAttemptAt.getTime() - today.getTime()).toBe(60_000);
    expect(retry(8, new Error(), today).status).toBe('FAILED');
    expect(retry(1, new MappingError('bad tax'), today).status).toBe('FAILED');
  });
});

it('replay of an invoice and its webhook emits a single stable Finance receipt under the tenant', async () => {
  type Row = { id: string; kind: string; sourceKey: string; status: string; attempts: number };
  const rows: Row[] = [];
  const db = {
    createMany: ({ data: [record] }: { data: Row[] }) => {
      if (!rows.find(r => r.sourceKey === record.sourceKey && r.kind === record.kind)) rows.push({ ...record, id: String(rows.length), attempts: 0, status: 'PENDING' });
    },
    findFirst: ({ where }: { where: Row & { payload?: { equals: string } } }) => rows.find(r =>
      r.kind === where.kind && r.status === where.status &&
      (where.payload ? (r as Row & { payload: { invoiceId: string } }).payload.invoiceId === where.payload.equals : r.sourceKey === where.sourceKey)),
    findMany: ({ where }: { where: Row }) => rows.filter(r => where.kind ? r.kind === where.kind && r.status === 'SYNCED' : r.status === 'PENDING').map(r => ({ ...r })),
    updateMany: ({ where, data }: { where: Row; data: Row }) => {
      const row = rows.find(r => r.id === where.id && r.attempts === where.attempts);
      if (!row) return { count: 0 };
      Object.assign(row, data, { attempts: data.status === 'RUNNING' ? row.attempts + 1 : row.attempts });
      return { count: 1 };
    },
  };
  const publish = vi.fn();
  const driver: ErpAdapter = {
    pushCustomer: vi.fn(async () => '1'), pushInvoice: vi.fn(async () => '2'), pushCreditNote: vi.fn(),
    pullAging: vi.fn(), pullPayments: async () => [{
      amount: '3.02', invoiceId: 'inv', externalId: 'p9', currency: 'EGP', method: 'BANK_TRANSFER', paidAt: today.toISOString(),
    }],
  };
  const ledger = createLedger({ erpSyncEntry: db } as unknown as IntegrationPrisma, { publish }, config, fetch, driver);
  const event = { type: 'invoice.cleared', tenantId: 'a', payload: { ...invoice, customer: { name: 'Co' } } };
  await ledger.consume({ ...event, tenantId: 'b' });
  expect(rows).toHaveLength(0);
  await ledger.consume(event);
  await ledger.consume(event);
  await ledger.drain(today);
  for (const time of [today, today, new Date(today.getTime() + 60_000)]) {
    await ledger.schedule(time, true);
    await ledger.drain(time);
    await ledger.drain(time);
  }
  expect(driver.pushInvoice).toHaveBeenCalledTimes(1);
  const credit = { tenantId: 'a', type: 'credit_note.issued', payload: {
    legalEntityId: 'legal', customerId: 'acct', amount: '5', currency: 'EGP', creditNoteId: 'cn',
    number: 'CN1', invoiceId: 'billing-1', invoiceNumber: 'BILL-1', financeInvoiceId: 'inv',
  } };
  await ledger.consume({ ...credit, payload: { ...credit.payload, legalEntityId: 'other' } });
  expect(rows.some(row => row.kind === 'CREDIT_NOTE')).toBe(false);
  await ledger.consume(credit);
  await ledger.consume(credit);
  await ledger.drain(today);
  expect(driver.pushCreditNote).toHaveBeenCalledTimes(1);
  expect(driver.pushCreditNote).toHaveBeenCalledWith(expect.objectContaining({ invoiceNumber: 'CN1' }), '1', expect.any(String), '2');
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith('nexus.finance.payments', expect.objectContaining({
    type: 'payment.received', tenantId: 'a', payload: expect.objectContaining({ paymentId: expect.stringMatching(/^nx-/), amount: '3.02', financeInvoiceId: 'inv' }),
  }));
});

it('protects the webhook and derives the tenant from the principal, ignoring the payment body', async () => {
  const app = Fastify();
  const notify = vi.fn(async () => true);
  let permissions: string[] = [];
  app.decorateRequest('user', null, []);
  app.addHook('preHandler', async request => {
    (request as unknown as { user: unknown }).user = { sub: 'user', tenantId: 'a', permissions };
  });
  await registerSyncRoutes(app, {} as never, { notify } as never);
  const id = 'clj8273000000t7s4w19jlpip';
  const url = '/api/v1/integrations/sync/erp/' + id + '/webhook';
  const send = () => app.inject({ method: 'POST', url, payload: { tenantId: 'b', amount: '500' } });
  expect((await send()).statusCode).toBe(403);
  expect(notify).not.toHaveBeenCalled();
  permissions = ['integrations:*'];
  expect((await send()).statusCode).toBe(202);
  expect(notify).toHaveBeenCalledWith('a', id);
  await app.close();
});
