import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerPaymentsRoutes } from './payments.routes.js';
import { externalProvidersEnabled } from '../lib/external-providers.js';

afterEach(() => vi.unstubAllEnvs());

it('requires an explicit production opt-in and honors a global disable', () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', undefined);
  expect(externalProvidersEnabled()).toBe(false);
  vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'true');
  vi.stubEnv('NEXUS_STRIPE_ENABLED', 'true');
  vi.stubEnv('NEXUS_STRIPE_EVIDENCE_REF', '');
  expect(externalProvidersEnabled()).toBe(false);
  vi.stubEnv('NEXUS_STRIPE_EVIDENCE_REF', 'local-fixture');
  expect(externalProvidersEnabled()).toBe(true);
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'false');
  expect(externalProvidersEnabled()).toBe(false);
});

it('keeps partial payments open, subtracts credits and posts one event per receipt', async () => {
  vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'false');
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { tenantId: 'tenant', sub: 'user', permissions: ['*'] } });
  });
  const invoiceId = 'clj8273000000t7s4w19jlpip';
  const payments: unknown[] = [];
  const tx = {
    $queryRaw: vi.fn(),
    invoice: { findFirst: () => ({ id: invoiceId, amount: 10, status: 'OPEN', currency: 'USD',
      payments, creditNotes: [{ status: 'ISSUED', amount: 2 }] }), update: vi.fn() },
    payment: { create: vi.fn(({ data }) => {
      const record = { id: String(payments.length + 1), stripePaymentIntentId: null, ...data };
      payments.push(record);
      return record;
    }) },
    outboxMessage: { create: vi.fn() },
  };
  const db = { $transaction: (run: (client: typeof tx) => unknown) => run(tx) };
  await registerPaymentsRoutes(app, db as never, {} as never);
  const pay = (amount: number, method = 'CASH', currency = 'USD', reference?: string, key?: string) => app.inject({
    method: 'POST', url: '/api/v1/billing/payments',
    headers: key ? { 'idempotency-key': key } : {},
    payload: { invoiceId, method, amount, currency, reference, status: 'COMPLETED' },
  });
  try {
    expect((await pay(1, 'STRIPE')).statusCode).toBe(503);
    expect((await pay(1)).statusCode).toBe(422);
    expect((await pay(1, 'CASH', 'USD', '   ')).statusCode).toBe(422);
    expect((await pay(1, 'CASH', 'EUR', 'ref-1')).statusCode).toBe(422);
    expect((await pay(3, 'CASH', 'USD', 'ref-1', 'key-1')).statusCode).toBe(201);
    const retry = await pay(3, 'CASH', 'USD', ' REF-1 ', 'key-1');
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ data: { id: '1' }, replayed: true });
    expect((await pay(4, 'CASH', 'USD', 'ref-1')).statusCode).toBe(409);
    expect((await pay(3, 'CASH', 'USD', 'ref-2', 'key-1')).statusCode).toBe(409);
    expect(tx.invoice.update).not.toHaveBeenCalled();
    expect((await pay(5.01, 'CASH', 'USD', 'ref-2')).statusCode).toBe(422);
    expect((await pay(5, 'CASH', 'USD', 'ref-2')).statusCode).toBe(201);
    expect((await pay(5, 'CASH', 'USD', 'ref-2')).statusCode).toBe(200);
    expect(tx.invoice.update).toHaveBeenCalledTimes(1);
    expect(tx.outboxMessage.create).toHaveBeenCalledTimes(2);
  } finally { await app.close(); }
});
