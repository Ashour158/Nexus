import { createTestEngineContext } from '@nexus/domain-core';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { sweepWorkspace } from '../workers/settlement.worker.js';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL;
it.skipIf(!url)('serializes recovery, quote expiry and void events on disposable PostgreSQL', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(target.pathname)) {
    throw new Error('Expected loopback test database');
  }
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  const db = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as FinancePrisma;
  const tenantId = randomUUID();
  const now = new Date('2026-12-16T12:00:00Z');
  const due = new Date('2026-11-30T12:00:00Z');
  const log = { warn: vi.fn() };
  try {
    await runInTenantScope({ tenantId }, async () => {
      const quote = await db.quote.create({ data: {
        tenantId, dealId: 'deal', accountId: 'buyer', ownerId: 'owner', quoteNumber: 'Q1',
        name: 'Expiry', status: 'SENT', validUntil: due, expiresAt: new Date('2027-01-01'),
      } });
      await db.quoteRevision.create({ data: { tenantId, quoteId: quote.id,
        version: 1, status: 'SENT', reason: 'sent', snapshot: {} } });
      const invoice = await db.invoice.create({ data: {
        tenantId, accountId: 'buyer', invoiceNumber: 'I1', status: 'SENT', issuedAt: due, sentAt: due,
        total: '100.01', subtotal: '100.01', dueDate: due,
      } });
      const sweep = () => sweepWorkspace(db, tenantId, log, now);
      await Promise.all([sweep(), sweep()]);
      await sweep();
      expect(await db.quote.findFirst({ where: { tenantId, id: quote.id } })).toMatchObject({ status: 'EXPIRED', version: 2 });
      expect(await db.invoice.findFirst({ where: { tenantId, id: invoice.id } })).toMatchObject({ status: 'OVERDUE', overdueAt: now });
      const service = createInvoicesService(db, {} as never);
      const cancel = () => service.voidInvoice(tenantId, invoice.id);
      const [a,b] = await Promise.all([cancel(), cancel()]);
      expect(a.voidedAt).toBeInstanceOf(Date);
      expect(a.voidedAt).toEqual(b.voidedAt);
      const events = await db.outboxMessage.findMany({ where: { tenantId } });
      const types = events.map(e => (e.headers as { eventType: string }).eventType);
      expect(types.filter(type => type !== 'notification.requested').sort()).toEqual(['invoice.overdue', 'invoice.voided', 'quote.expired']);
      // Only the tenant job installs the SQL triggers. The root db-push job
      // verifies the same lifecycle without installing database functions.
      if (!process.env.NEXUS_TEST_FINANCE_APP_DATABASE_URL) return;
      const schedules = events.filter(e => e.topic === 'nexus.platform.notifications').map(e => e.payload);
      expect(schedules).toHaveLength(2);
      expect(schedules).toEqual(expect.arrayContaining([
        expect.objectContaining({ sourceId: quote.id, reminderKey: 'QUOTE_EXPIRING', userId: 'owner' }),
        expect.objectContaining({ sourceId: quote.id, reminderKey: 'QUOTE_EXPIRING', dueAt: null, userId: null }),
      ]));
    });
  } finally {
    await raw.outboxMessage.deleteMany({ where: { tenantId } });
    await raw.cpqTransitionLedger.deleteMany({ where: { tenantId } });
    await raw.invoice.deleteMany({ where: { tenantId } });
    await raw.quote.deleteMany({ where: { tenantId } });
    await raw.$disconnect();
  }
}, 45000);

it.skipIf(!url)('allows one order and one conversion for competing requests on an approved revision', async () => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(target.pathname)) {
    throw new Error('Expected loopback test database');
  }
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  const db = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as FinancePrisma;
  const tenantId = randomUUID();
  const actor = { userId: randomUUID(), tenantId, roles: ['admin'], permissions: ['*'] };
  const commercial = createCommercialRecordsUseCase({
    prisma: db,
    producer: { publish: vi.fn() } as never,
    quotes: {} as never, discountRequests: {} as never, pricingEngine: {} as never,
    checkDiscountApproval: vi.fn(),
  });
  try {
    await runInTenantScope({ tenantId }, async () => {
      const quote = await db.quote.create({ data: {
        tenantId, dealId: 'deal', accountId: 'buyer', ownerId: actor.userId, quoteNumber: 'Q-RACE',
        name: 'Concurrency test', status: 'ACCEPTED', approvalRequired: true, approvalStatus: 'APPROVED',
        currency: 'USD', subtotal: 100, total: 100,
      } });
      await db.quoteRevision.create({ data: {
        tenantId, quoteId: quote.id, version: quote.version, status: quote.status, reason: 'accepted', snapshot: {},
      } });
      const convert = (key: string) => commercial.convertQuoteToOrder(
        createTestEngineContext({ audit: { actor, source: 'api', requestId: key } }),
        quote.id, { idempotencyKey: key },
      );
      const results = await Promise.allSettled([convert('one'), convert('two')]);
      const winner = results.findIndex(result => result.status === 'fulfilled');
      if (winner < 0) throw (results[0] as PromiseRejectedResult).reason;
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const order = await convert(winner === 0 ? 'one' : 'two');
      const orders = await db.salesOrder.findMany({ where: { tenantId, quoteId: quote.id } });
      expect(orders).toHaveLength(1);
      expect(order.id).toBe(orders[0]?.id);
      expect(await db.quote.findFirst({ where: { tenantId, id: quote.id } })).toMatchObject({ status: 'CONVERTED', version: 2 });
    });
  } finally {
    await raw.$disconnect();
  }
}, 30_000);
