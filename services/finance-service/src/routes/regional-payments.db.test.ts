import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import type { FinancePrisma } from '../prisma.js';
import { PERMISSIONS, createTenantScopedClient, enterTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import { computeTapHashstring } from '../lib/payment-gateways/index.js';
import { registerRegionalPaymentsRoutes } from './regional-payments.routes.js';

const url = process.env.FINANCE_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_FINANCE_DATABASE_URL;
it.skipIf(!url)('binds Tap charges to the original invoice and retains one refund exception on replay', async () => {
  const db = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(db.hostname) ||
      !/^\/(qa_[a-z0-9_]+|nexus_suite_finance_service|nexus_finance)$/.test(db.pathname)) {
    throw new Error('Expected isolated local finance QA database');
  }
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  const tenantId = randomUUID(), where = { tenantId }, secret = randomUUID(), charge = randomUUID();
  const app = Fastify();
  const transport = vi.fn(async () => Response.json({
    id: charge, amount: 100, currency: 'SAR', transaction: { url: 'https://checkout.example/charge' },
  }));
  try {
    vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'true');
    vi.stubEnv('NEXUS_TAP_ENABLED', 'true');
    vi.stubEnv('NEXUS_TAP_EVIDENCE_REF', 'test-only');
    vi.stubEnv('TAP_SECRET_KEY', secret);
    vi.stubGlobal('fetch', transport);
    app.addHook('onRequest', async request => {
      if (request.url.includes('/invoices/')) enterTenantScope({ tenantId });
      request.user = { tenantId, permissions: [PERMISSIONS.INVOICES.UPDATE, PERMISSIONS.INVOICES.READ] } as never;
    });
    const scoped = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as FinancePrisma;
    await registerRegionalPaymentsRoutes(app, scoped, {} as never);
    const make = () => raw.invoice.create({ data: {
      tenantId, accountId: randomUUID(), status: 'SENT', sentAt: new Date(), issuedAt: new Date(),
      invoiceNumber: randomUUID(), subtotal: 100, total: 100, currency: 'SAR',
    } });
    const { id } = await make(), other = await make();
    const path = '/api/v1/invoices/' + id + '/payment-link';
    const link = await app.inject({ method: 'POST', url: path, payload: { provider: 'TAP' } });
    expect(link.statusCode, link.body).toBe(201);
    expect(transport).toHaveBeenCalledTimes(1);
    const post = (invoiceId: string, status: string) => {
      const fields = { id: charge, amount: 100, currency: 'SAR', status, created: '1765910000000',
        gatewayReference: 'gw', paymentReference: charge };
      return app.inject({ method: 'POST', url: '/api/v1/webhooks/tap',
        headers: { hashstring: computeTapHashstring(fields, secret) },
        payload: { id: charge, status, amount: 100, currency: 'SAR', metadata: { tenantId, invoiceId },
          reference: { gateway: 'gw', payment: charge }, transaction: { created: fields.created } },
      });
    };
    expect((await post(other.id, 'CAPTURED')).statusCode).toBe(409);
    expect(await raw.payment.count({ where })).toBe(0);
    const paid = await post(id, 'CAPTURED');
    expect(paid.statusCode, paid.body).toBe(200);
    expect((await post(id, 'CAPTURED')).json().data.duplicate).toBe(true);
    const reviews = await Promise.all([post(id, 'REFUNDED'), post(id, 'REFUNDED')]);
    expect(reviews.map(r => r.json().data.duplicate).sort()).toEqual([false, true]);
    const summary = (await app.inject({ method: 'GET', url: path + 's' })).json();
    expect(summary.exceptions).toHaveLength(1);
    expect(summary.exceptions[0].action).toBe('REFUNDED');
    expect(await raw.payment.count({ where })).toBe(1);
    expect((await raw.invoice.findFirstOrThrow({ where: { tenantId, id } })).paidAmount?.toString()).toBe('100');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await app.close();
    await raw.payment.deleteMany({ where });
    await raw.cpqTransitionLedger.deleteMany({ where });
    await raw.outboxMessage.deleteMany({ where });
    await raw.invoice.deleteMany({ where });
    await raw.$disconnect();
  }
});
