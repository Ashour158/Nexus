import Fastify from 'fastify';
import { createHmac, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/billing-client/index.js';
import { billDue, cancelSubscription } from '../lib/subscription.poller.js';
import { registerWebhooksRoutes } from '../routes/webhooks.routes.js';

const url = process.env.BILLING_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_BILLING_DATABASE_URL;
it.skipIf(!url)('claims one midmonth renewal and settles a signed callback once', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !/^\/(test_|qa_|codex_|nexus_suite_billing_service$)/.test(target.pathname)) {
    throw new Error('Expected isolated billing database');
  }
  const db = new PrismaClient({ datasources: { db: { url: url! } } });
  const tenantId = randomUUID(), where = { tenantId };
  const customerId = randomUUID();
  const currentPeriodStart = new Date('2026-11-15T00:00:00Z');
  const currentPeriodEnd = new Date('2026-12-15T00:00:00Z');
  const now = new Date('2026-12-16T00:00:00Z');
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  const app = Fastify();
  try {
    const plan = await db.plan.create({ data: { tenantId, name: 'Support', amount: '100', taxRate: '10' } });
    const sub = await db.subscription.create({ data: { tenantId, planId: plan.id, customerId, currentPeriodStart, currentPeriodEnd } });
    const run = () => billDue(db, log, now, tenantId, false);
    expect((await Promise.all([run(), run()])).sort()).toEqual([0,1]);
    expect(await run()).toBe(0);
    expect(await db.invoice.count({ where })).toBe(1);
    expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'invoice.created' } })).toBe(1);
    const stripeInvoiceId = 'in_' + randomUUID();
    const invoice = await db.invoice.findFirstOrThrow({ where });
    expect(invoice.amount.toFixed(2)).toBe('110.00');
    await db.invoice.update({ where: { id: invoice.id }, data: { stripeInvoiceId } });
    const secret = randomUUID();
    vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'true');
    vi.stubEnv('NEXUS_STRIPE_ENABLED', 'true');
    vi.stubEnv('NEXUS_STRIPE_EVIDENCE_REF', 'local-fixture');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret);
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    await registerWebhooksRoutes(app, db, {} as never, db);
    const send = (amount: number, valid = true) => {
      const payload = JSON.stringify({ type: 'invoice.payment_succeeded', data: { object: {
        id: stripeInvoiceId, status: 'paid', payment_intent: 'pi_' + invoice.id, amount_paid: amount, currency: 'usd',
      } } }, null, 2);
      const ts = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', valid ? secret : 'bad').update(ts + '.' + payload).digest('hex');
      return app.inject({ method: 'POST', url: '/api/v1/webhooks/stripe', payload,
        headers: { 'content-type': 'application/json', 'stripe-signature': 't=' + ts + ',v1=' + signature } });
    };
    expect((await send(11000, false)).statusCode).toBe(400);
    expect((await send(11001)).statusCode).toBe(503);
    expect(await db.payment.count({ where })).toBe(0);
    expect((await Promise.all([send(11000), send(11000)])).map(r => r.statusCode)).toEqual([200,200]);
    expect(await db.payment.count({ where })).toBe(1);
    expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'payment.received' } })).toBe(1);
    expect((await send(10000)).statusCode).toBe(503);
    const cancel = () => cancelSubscription(db, tenantId, sub.id, 'provider', now);
    expect(await cancel()).toBe(true);
    expect(await cancel()).toBe(false);
    const trial = await db.subscription.create({ data: {
      tenantId, planId: plan.id, customerId, currentPeriodStart, currentPeriodEnd,
      status: 'TRIALING', trialEnd: new Date('2026-12-05T00:00:00Z'),
    } });
    expect(await billDue(db, log, now, tenantId, true)).toBe(1);
    expect(await run()).toBe(0);
    expect(await db.subscription.findUnique({ where: { id: trial.id } })).toMatchObject({
      currentPeriodStart: trial.trialEnd, currentPeriodEnd: new Date('2027-01-05T00:00:00Z'),
    });
    expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'subscription.activated' } })).toBe(1);
    expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'subscription.cancelled' } })).toBe(1);
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    await db.payment.deleteMany({ where });
    await db.invoice.deleteMany({ where });
    await db.subscription.deleteMany({ where });
    await db.plan.deleteMany({ where });
    await db.outboxMessage.deleteMany({ where });
    await db.$disconnect();
  }
}, 15000);
