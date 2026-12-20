import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { registerCreditNotesRoutes } from './creditnotes.routes.js';

it('persists a credit and its entity in the same transaction even with no producer', async () => {
  const app = Fastify();
  app.decorateRequest('user', null, []);
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { tenantId: 'tenant', sub: 'user', permissions: ['*'] } });
  });
  const write = vi.fn();
  const invoiceId = 'clj8273000000t7s4w19jlpip';
  const tx = {
    $queryRaw: vi.fn(),
    invoice: { findFirst: () => ({ id: invoiceId, number: 'B1', customerId: 'c', financeInvoiceId: 'linked',
      payments: [], creditNotes: [], amount: '10', status: 'SENT', currency: 'USD' }) },
    creditNote: { count: () => 0, create: ({ data }: any) => ({ ...data, id: 'cn', status: 'ISSUED', createdAt: new Date() }) },
    outboxMessage: { create: write },
  };
  const db = { $transaction: (run: (client: typeof tx) => unknown) => run(tx) };
  await registerCreditNotesRoutes(app, db as never, {} as never, async () => ['credit_notes']);
  const response = await app.inject({ method: 'POST', url: '/api/v1/billing/invoices/' + invoiceId + '/credit-notes',
    payload: { legalEntityId: 'company', amount: 1, reason: 'return' } });
  expect(response.statusCode, response.body).toBe(201);
  expect(write).toHaveBeenCalledWith({ data: expect.objectContaining({
    eventType: 'credit_note.issued', tenantId: 'tenant', payload: expect.objectContaining({
      legalEntityId: 'company', financeInvoiceId: 'linked', creditNoteId: 'cn',
    }),
  }) });
  for (const change of [{ amount: 0.001 }, { currency: 'EUR' }, { amount: 11 }, { reason: ' ' }]) {
    const rejected = await app.inject({ method: 'POST', url: '/api/v1/billing/invoices/' + invoiceId + '/credit-notes',
      payload: { legalEntityId: 'company', amount: 1, reason: 'return', ...change } });
    expect(rejected.statusCode).toBeGreaterThanOrEqual(400);
  }
  expect(write).toHaveBeenCalledTimes(1);
  await app.close();
});
