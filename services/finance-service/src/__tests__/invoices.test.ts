import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import supertest from 'supertest';

const baseUrl = process.env.FINANCE_SERVICE_TEST_URL ?? 'http://localhost:3002';
const request = supertest(baseUrl);
const token = process.env.FINANCE_TEST_TOKEN;
let sentInvoiceId = process.env.FINANCE_TEST_SENT_INVOICE_ID;
let paidInvoiceId = process.env.FINANCE_TEST_PAID_INVOICE_ID;
let draftInvoiceId = process.env.FINANCE_TEST_DRAFT_INVOICE_ID;

describe('finance-service invoices integration', () => {
  // The matrix owns a disposable database. Keep external smoke runs read-only
  // at setup and use the caller's explicit invoice IDs there.
  if (process.env.FINANCE_SUITE_FIXTURES === '1') {
    const url = process.env.FINANCE_TEST_DATABASE_URL;
    if (!url || !token) throw new Error('Invoice fixtures require a database and a signed suite user');
    const db = new PrismaClient({ datasources: { db: { url } } });
    const tenantId = 'suite-tenant';
    const seed = async (status: 'DRAFT' | 'SENT' | 'PAID') => {
      const row = await db.invoice.create({
        data: {
          tenantId, status, invoiceNumber: `SUITE-${status}`, accountId: 'suite-account',
          currency: 'USD', subtotal: '100.00', total: '100.00',
        },
      });
      return row.id;
    };
    beforeAll(async () => {
      sentInvoiceId = await seed('SENT');
      paidInvoiceId = await seed('PAID');
      draftInvoiceId = await seed('DRAFT');
    });
    afterAll(async () => {
      await db.payment.deleteMany({ where: { tenantId, invoice: { invoiceNumber: { startsWith: 'SUITE-' } } } });
      await db.invoice.deleteMany({ where: { tenantId, invoiceNumber: { startsWith: 'SUITE-' } } });
      await db.$disconnect();
    });
  }

  it('GET /api/v1/invoices returns list', async () => {
    if (!token) return;
    const response = await request.get('/api/v1/invoices').set('authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.data?.data)).toBe(true);
  });

  it('POST /api/v1/invoices/:id/mark-paid transitions SENT to PAID', async () => {
    if (!token || !sentInvoiceId) return;
    const response = await request
      .post(`/api/v1/invoices/${sentInvoiceId}/mark-paid`)
      .set('authorization', `Bearer ${token}`)
      .send({});
    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe('PAID');
  });

  it('POST /api/v1/invoices/:id/mark-paid already PAID returns 409', async () => {
    if (!token || !paidInvoiceId) return;
    const response = await request
      .post(`/api/v1/invoices/${paidInvoiceId}/mark-paid`)
      .set('authorization', `Bearer ${token}`)
      .send({});
    expect(response.status).toBe(409);
  });

  it('POST /api/v1/invoices/:id/send transitions DRAFT to SENT', async () => {
    if (!token || !draftInvoiceId) return;
    const response = await request
      .post(`/api/v1/invoices/${draftInvoiceId}/send`)
      .set('authorization', `Bearer ${token}`)
      .send({});
    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe('SENT');
  });
});
