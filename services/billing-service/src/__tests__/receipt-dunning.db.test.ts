import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { globalErrorHandler, PERMISSIONS, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/billing-client/index.js';
import { createBillingPrisma, type BillingPrisma } from '../prisma.js';
import { resolveTenantEntitlements } from '../lib/entitlements.js';
import { cancelSubscription, startSubscriptionPoller } from '../lib/subscription.poller.js';
import * as stripe from '../lib/stripe.js';
import { registerPaymentsRoutes } from '../routes/payments.routes.js';
import { registerCreditNotesRoutes } from '../routes/creditnotes.routes.js';
import { registerInvoicesRoutes } from '../routes/invoices.routes.js';

const url = process.env.BILLING_TEST_APP_DATABASE_URL ?? process.env.BILLING_TEST_DATABASE_URL
  ?? process.env.NEXUS_TEST_BILLING_DATABASE_URL;
const day = 86_400_000;

async function fixture(db: BillingPrisma, tenantId: string) {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {
    Object.assign(req, { user: { tenantId, sub: 'operator', permissions: [
      PERMISSIONS.INVOICES.READ, PERMISSIONS.INVOICES.UPDATE, PERMISSIONS.INVOICES.VOID, PERMISSIONS.BILLING.CREDIT,
    ] } });
  });
  await registerPaymentsRoutes(app, db, {} as never);
  await registerInvoicesRoutes(app, db);
  await registerCreditNotesRoutes(app, db, {} as never, async () => ['credit_notes']);
  await app.ready();
  const base = Date.now() - 1000;
  const at = (offset: number) => new Date(base + offset * day);
  const customerId = randomUUID();
  const plan = await db.plan.create({ data: { tenantId, name: 'Support', amount: 110, features: ['support'] } });
  const sub = await db.subscription.create({ data: {
    tenantId, planId: plan.id, customerId, currentPeriodStart: at(-10), currentPeriodEnd: at(20),
  } });
  const addInvoice = (due = -1, stripeInvoiceId?: string) => db.invoice.create({ data: {
    tenantId, customerId, subscriptionId: sub.id, number: randomUUID(), amount: 110,
    currency: 'USD', status: 'OPEN', dueDate: at(due), stripeInvoiceId,
  } });
  const invoice = await addInvoice();
  const subscription = () => db.subscription.findUniqueOrThrow({ where: { tenantId, id: sub.id } });
  const entitlements = () => resolveTenantEntitlements(db, tenantId);
  const events = (eventType: string) => db.outboxMessage.count({ where: { tenantId, eventType } });
  const balance = async () => (await app.inject({
    method: 'GET', url: '/api/v1/billing/invoices/' + invoice.id,
  })).json().data.balance;
  const pay = (amount: number, reference: string, key?: string, invoiceId = invoice.id, legacy = false) => app.inject({
    method: 'POST', url: '/api/v1/billing/payments', headers: key ? { 'idempotency-key': key } : {},
    payload: { invoiceId, amount, method: 'BANK_TRANSFER', status: 'COMPLETED', currency: 'USD',
      ...(legacy ? { metadata: { reference } } : { reference }) },
  });
  const credit = (amount: number, invoiceId = invoice.id) => app.inject({
    method: 'POST', url: '/api/v1/billing/invoices/' + invoiceId + '/credit-notes',
    payload: { amount, reason: 'Adjustment', legalEntityId: 'issuer' },
  });
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  async function poll(offset: number) {
    const poller = startSubscriptionPoller(db, {} as never, async () => [tenantId], { log, now: () => at(offset) });
    try { return await poller.runOnce(); }
    finally { poller.stop(); }
  }
  return { app, db, tenantId, sub, invoice, addInvoice, subscription, entitlements, events, balance, pay, credit, poll, log };
}

function billingCase(name: string, check: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it.skipIf(!url)(name, async () => {
    const target = new URL(url!);
    if (!['127.0.0.1', 'localhost'].includes(target.hostname) ||
        !/^\/(test_|qa_|codex_|nexus_suite_billing_service$)/.test(target.pathname)) {
      throw new Error('Expected isolated billing database');
    }
    vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'false');
    const raw = new PrismaClient({ datasources: { db: { url: url! } } });
    const db = createBillingPrisma(() => raw);
    const tenantId = randomUUID();
    const where = { tenantId };
    try {
      await runInTenantScope({ tenantId }, async () => {
        try {
          const f = await fixture(db, tenantId);
          try {
            await check(f);
            expect(f.log.warn).not.toHaveBeenCalled();
          } finally { await f.app.close(); }
        } finally {
          await db.payment.deleteMany({ where });
          await db.creditNote.deleteMany({ where });
          await db.invoice.deleteMany({ where });
          await db.subscription.deleteMany({ where });
          await db.plan.deleteMany({ where });
          await db.outboxMessage.deleteMany({ where });
        }
      });
    } finally {
      await raw.$disconnect();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 20_000);
}

billingCase('one transfer survives simultaneous, sequential and post-settlement retries', async f => {
  const send = () => f.pay(55, 'bank-1', 'key-1');
  const responses = await Promise.all([send(), send(), send(), send()]);
  expect(responses.map(r => r.statusCode).sort()).toEqual([200, 200, 200, 201]);
  const id = responses[0].json().data.id;
  for (const response of responses) expect(response.json().data.id).toBe(id);
  expect((await send()).json()).toMatchObject({ replayed: true, data: { id } });
  expect((await f.pay(55, ' BANK-1 ', 'changed-key', f.invoice.id, true)).json().data.id).toBe(id);
  expect((await f.pay(56, 'bank-1')).statusCode).toBe(409);
  expect((await f.pay(55, 'bank-2', 'key-1')).statusCode).toBe(409);
  const other = await f.addInvoice();
  expect((await f.pay(55, 'bank-1', 'new-key', other.id)).statusCode).toBe(409);
  expect((await f.pay(55, 'different', 'key-1', other.id)).statusCode).toBe(409);
  expect(await f.db.payment.count({ where: { tenantId: f.tenantId } })).toBe(1);
  expect(await f.events('payment.received')).toBe(1);
  expect(await f.balance()).toMatchObject({ paid: '55.00', outstanding: '55.00' });
  const final = await f.pay(55, 'bank-2', 'key-2');
  expect(final.statusCode).toBe(201);
  expect((await f.pay(55, 'bank-2', 'key-2')).json().data.id).toBe(final.json().data.id);
  expect(await f.events('payment.received')).toBe(2);
  expect((await f.balance()).outstanding).toBe('0.00');
});

billingCase('distinct invoices cannot concurrently claim one remittance', async f => {
  const other = await f.addInvoice();
  const results = await Promise.all([f.pay(55, 'transfer', 'key-a'), f.pay(55, 'TRANSFER', 'key-b', other.id)]);
  expect(results.map(r => r.statusCode).sort()).toEqual([201, 409]);
  expect(await f.events('payment.received')).toBe(1);
});

billingCase('a partial payment keeps dunning, full settlement keeps access through day eight', async f => {
  expect((await f.poll(0)).pastDue).toBe(1);
  expect((await f.pay(55, 'one')).statusCode).toBe(201);
  expect((await f.subscription()).status).toBe('PAST_DUE');
  const retries = await Promise.all([f.poll(1), f.poll(1)]);
  expect(retries.map(r => r.dunningRetries).sort()).toEqual([0, 1]);
  expect((await f.pay(55, 'two')).statusCode).toBe(201);
  expect(await f.subscription()).toMatchObject({
    status: 'ACTIVE', dunningAttempts: 0, pastDueSince: null, lastDunningAt: null, cancelledAt: null,
  });
  for (const offset of [1, 3, 5, 7, 8]) {
    expect(await f.poll(offset)).toMatchObject({ dunningRetries: 0, expired: 0, pastDue: 0 });
  }
  expect(await f.events('subscription.payment_retry')).toBe(1);
  expect(await f.events('subscription.cancelled')).toBe(0);
  expect(await f.entitlements()).toMatchObject({ status: 'ACTIVE', features: ['support'] });
});

billingCase('issued credits clear only overdue debt, including other open invoices', async f => {
  const second = await f.addInvoice();
  await f.addInvoice(15);
  expect((await f.poll(0)).pastDue).toBe(1);
  expect((await f.credit(110)).statusCode).toBe(201);
  expect((await f.subscription()).status).toBe('PAST_DUE');
  expect((await f.credit(55, second.id)).statusCode).toBe(201);
  expect((await f.poll(1)).dunningRetries).toBe(1);
  expect((await f.pay(55, 'final', undefined, second.id)).statusCode).toBe(201);
  expect((await f.subscription()).status).toBe('ACTIVE');
  expect((await f.poll(8)).expired).toBe(0);
  expect(await f.events('credit_note.issued')).toBe(2);
});

billingCase('a reversed transfer reopens collection, while its delayed replay cannot undo the reversal', async f => {
  await f.poll(0);
  const paid = await f.pay(110, 'first');
  expect((await f.subscription()).status).toBe('ACTIVE');
  await f.db.payment.update({ where: { tenantId: f.tenantId, id: paid.json().data.id }, data: { status: 'REFUNDED' } });
  expect((await f.poll(1)).pastDue).toBe(1);
  expect((await f.balance()).outstanding).toBe('110.00');
  expect((await f.pay(110, 'first')).statusCode).toBe(409);
  expect((await f.pay(110, 'replacement')).statusCode).toBe(201);
  expect((await f.subscription()).status).toBe('ACTIVE');
});

billingCase('stale zero balances are rechecked at both retry and expiry', async f => {
  await f.poll(0);
  await f.db.payment.create({ data: {
    tenantId: f.tenantId, invoiceId: f.invoice.id, status: 'COMPLETED', amount: 110, method: 'CASH', reference: 'LEGACY',
  } });
  expect((await f.poll(1)).dunningRetries).toBe(0);
  expect((await f.subscription()).status).toBe('ACTIVE');
  await f.db.subscription.update({ where: { id: f.sub.id, tenantId: f.tenantId },
    data: { status: 'PAST_DUE', pastDueSince: new Date(Date.now() - 9 * day), dunningAttempts: 4 } });
  expect((await f.poll(8)).expired).toBe(0);
  expect((await f.subscription()).status).toBe('ACTIVE');
  expect(await f.events('subscription.cancelled')).toBe(0);
  expect(await f.events('subscription.payment_retry')).toBe(0);
});

billingCase('payment concurrent with expiry preserves access, scheduled cancellation still ends it', async f => {
  await f.poll(0);
  for (const offset of [1, 3, 5, 7]) expect((await f.poll(offset)).dunningRetries).toBe(1);
  const [, paid] = await Promise.all([f.poll(8), f.pay(110, 'boundary')]);
  expect(paid.statusCode).toBe(201);
  expect(await f.entitlements()).toMatchObject({ status: 'ACTIVE', features: ['support'] });
  await f.db.subscription.update({ where: { tenantId: f.tenantId, id: f.sub.id },
    data: { cancelAtPeriodEnd: true, autoRenew: false } });
  expect((await f.poll(20)).cancelled).toBe(1);
  expect(await f.entitlements()).toMatchObject({ features: [] });
  expect((await f.pay(110, 'boundary')).statusCode).toBe(200);
  expect((await f.subscription()).status).toBe('CANCELLED');
});

billingCase('unpaid debt expires, and a late full credit can restore that term', async f => {
  await f.poll(0);
  for (const offset of [1, 3, 5, 7]) await f.poll(offset);
  expect((await f.poll(7)).expired).toBe(0);
  expect((await f.poll(8)).expired).toBe(1);
  expect((await f.entitlements()).features).toEqual([]);
  expect((await f.credit(110)).statusCode).toBe(201);
  expect(await f.entitlements()).toMatchObject({ status: 'ACTIVE', features: ['support'] });
});

billingCase('explicit cancellation after exhaustion cannot be undone by late receipts', async f => {
  await f.poll(0);
  for (const offset of [1, 3, 5, 7, 8]) await f.poll(offset);
  await cancelSubscription(f.db, f.tenantId, f.sub.id, 'provider', new Date());
  expect((await f.pay(110, 'late')).statusCode).toBe(201);
  expect((await f.entitlements()).features).toEqual([]);
  expect(await f.events('subscription.cancelled')).toBe(1);
});

billingCase('a mismatched provider balance cannot overcharge a partially paid invoice', async f => {
  const provider = await f.addInvoice(-2, 'in_partial');
  const retrieve = vi.fn(async () => ({
    id: 'in_partial', status: 'open', amount_paid: 0, amount_remaining: 11000, currency: 'usd',
  }));
  const pay = vi.fn();
  vi.spyOn(stripe, 'getStripe').mockReturnValue({ invoices: { retrieve, pay } } as never);
  await f.poll(0);
  expect((await f.pay(55, 'partial', undefined, provider.id)).statusCode).toBe(201);
  expect((await f.poll(1)).dunningRetries).toBe(0);
  expect(pay).not.toHaveBeenCalled();
  expect(retrieve).toHaveBeenCalledTimes(1);
  expect((await f.subscription()).dunningAttempts).toBe(0);
  expect(f.log.warn).toHaveBeenCalledTimes(1);
  f.log.warn.mockClear();
});

billingCase('a provider retry settles only the selected debt and never charges a future invoice', async f => {
  const provider = await f.addInvoice(-2, 'in_due');
  await f.addInvoice(14, 'in_future');
  const retrieve = vi.fn(async () => ({
    id: 'in_due', status: 'open', amount_paid: 0, amount_remaining: 11000, currency: 'usd',
  }));
  const pay = vi.fn(async () => ({
    id: 'in_due', status: 'paid', payment_intent: 'pi_' + provider.id, amount_paid: 11000, currency: 'usd',
  }));
  vi.spyOn(stripe, 'getStripe').mockReturnValue({ invoices: { retrieve, pay } } as never);
  await f.poll(0);
  expect((await f.poll(1)).dunningRetries).toBe(1);
  expect((await f.subscription()).status).toBe('PAST_DUE');
  expect((await f.poll(3)).dunningRetries).toBe(1);
  expect(pay).toHaveBeenCalledTimes(1);
  expect(retrieve).toHaveBeenCalledTimes(1);
  expect((await f.pay(110, 'manual')).statusCode).toBe(201);
  expect((await f.subscription()).status).toBe('ACTIVE');
});
