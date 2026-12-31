import Fastify from 'fastify';
import { registerKitsRoutes } from '../routes/kits.routes.js';
import { registerSubscriptionsRoutes } from '../routes/subscriptions.routes.js';
import { approvalPolicy } from '../services/quote-pricing.js';
import { registerInternalRatesRoutes } from '../routes/internal-rates.routes.js';
import { createTestEngineContext } from '@nexus/domain-core';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { sweepWorkspace } from '../workers/settlement.worker.js';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_FINANCE_DATABASE_URL;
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
      expect(types.filter(type => !['notification.requested', 'reporting.quote_snapshot'].includes(type)).sort())
        .toEqual(['invoice.overdue', 'invoice.voided', 'quote.expired']);
      // Only the tenant job installs the SQL triggers. The root db-push job
      // verifies the same lifecycle without installing database functions.
      if (!process.env.NEXUS_TEST_FINANCE_APP_DATABASE_URL) return;
      const snapshots = events.filter(e => e.eventType === 'reporting.quote_snapshot');
      expect(snapshots.map(e => (e.payload as { status: string }).status).sort()).toEqual(['EXPIRED', 'SENT']);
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
  let interrupt = true;
  let rejectSubscription=true;
  const failing = raw.$extends({ query: { outboxMessage: {
    async create({ args, query }) {
      if (rejectSubscription && args.data.eventType === 'subscription.created') {
        rejectSubscription=false;
        throw new Error('Simulated subscription interruption');
      }
      if (interrupt && args.data.eventType === 'quote.converted_to_order') {
        interrupt = false;
        throw new Error('Simulated outbox interruption');
      }
      return query(args);
    },
  } } });
  const commercial = createCommercialRecordsUseCase({
    prisma: createTenantScopedClient(failing, { onMissingTenant: 'throw' }) as unknown as FinancePrisma,
    producer: { publish: vi.fn() } as never,
    quotes: {} as never, discountRequests: {} as never, pricingEngine: {} as never,
    checkDiscountApproval: vi.fn(),
  });
  try {
    await runInTenantScope({ tenantId }, async () => {
      // Exercise the local credit check regardless of the host's CRM_SERVICE_URL.
      await db.accountCreditProfile.create({ data: { tenantId, accountId: 'buyer', currency: 'USD', creditLimit: '500' } });
      const policy = await approvalPolicy(db, tenantId, { currency: 'USD', subtotal: 100, total: 100, discountAmount: 0 });
      const recurring = await db.product.create({ data: {
        tenantId, name:'Support', sku:'RECURRING', currency:'USD', listPrice:50,
        billingPeriod:'QUARTERLY', billingType:'RECURRING',
      } });
      const catalog=Fastify();
      catalog.addHook('onRequest',async request=>{request.user={tenantId,sub:actor.userId,
        permissions:['products:read','products:create','products:update','products:delete']} as never;});
      await registerKitsRoutes(catalog,db);
      try {
        const payload={name:'Premier',currency:'USD',listPrice:100,items:[{productId:recurring.id,quantity:2}]};
        const url='/api/v1/product-kits';
        const create=await catalog.inject({method:'POST',url,payload});
        expect(create.statusCode,create.body).toBe(201);
        const itemUrl=url+'/'+create.json().data.id;
        const rows=(await catalog.inject(url)).json().data;
        expect(rows[0].items[0].product.name).toBe('Support');
        for (const invalid of [{currency:'EUR'}, {items:[{productId:randomUUID()}]}, {items:[...payload.items,...payload.items]}]) {
          const result=await catalog.inject({method:'PATCH',url:itemUrl,payload:invalid});
          expect(result.statusCode).toBeGreaterThanOrEqual(400);
        }
        expect(await db.productKitItem.count({where:{tenantId}})).toBe(1);
        const update=await catalog.inject({method:'PATCH',url:itemUrl,payload:{...payload,name:'Updated'}});
        expect(update.statusCode,update.body).toBe(200);
        const removed=await catalog.inject({method:'DELETE',url:itemUrl});
        expect(removed.statusCode,removed.body).toBe(200);
        expect((await catalog.inject(url)).json().data).toEqual([]);
        const kitEvents = await db.outboxMessage.findMany({ where: { tenantId, aggregateType: 'product_kit' } });
        expect(kitEvents.map(row => row.eventType).sort()).toEqual(['kit.created','kit.deleted','kit.updated']);
        for (const row of kitEvents) {
          expect(row.headers).toMatchObject({ tenantId, eventType: row.eventType, source: 'finance-service' });
        }
      } finally {await catalog.close();}
      const quote = await db.quote.create({ data: {
        lineItems: [1,2].map(() => ({ productId:recurring.id, quantity:1, unitPrice:50 })),
        approvalLevel: 1, requiredApprovalLevel: 1, version: 4,
        pricingBreakdown: { ...policy, approvalRequestId: 'request', approvalVersion: 1,
          approvedDecision: { requestId: 'request', version: 1, approvedById: 'manager' } },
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
      await expect(convert('one')).rejects.toThrow('Simulated subscription interruption');
      const failure = await db.outboxMessage.findFirstOrThrow({where:{tenantId,eventType:'subscription.creation_failed'}});
      expect(failure.payload).toMatchObject({quoteId:quote.id,conversionRolledBack:true});
      expect(JSON.stringify(failure.payload)).not.toContain('Simulated');
      expect(await db.salesOrder.count({where:{tenantId}})).toBe(0);
      await expect(convert('one')).rejects.toThrow('Simulated outbox interruption');
      expect(await db.subscription.count({where:{tenantId}})).toBe(0);
      expect(await db.outboxMessage.count({where:{tenantId,eventType:'subscription.created'}})).toBe(0);
      expect(await db.salesOrder.count({ where: { tenantId } })).toBe(0);
      expect(await db.cpqTransitionLedger.count({ where: { tenantId } })).toBe(0);
      expect(await db.quote.findFirst({ where: { tenantId, id: quote.id } })).toMatchObject({ status: 'ACCEPTED', version: 4 });
      const results = await Promise.allSettled([convert('one'), convert('two')]);
      const winner = results.findIndex(result => result.status === 'fulfilled');
      if (winner < 0) throw (results[0] as PromiseRejectedResult).reason;
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const order = await convert(winner === 0 ? 'one' : 'two');
      const orders = await db.salesOrder.findMany({ where: { tenantId, quoteId: quote.id } });
      expect(orders).toHaveLength(1);
      expect(order.id).toBe(orders[0]?.id);
      expect(await db.quote.findFirst({ where: { tenantId, id: quote.id } })).toMatchObject({ status: 'CONVERTED', version: 5 });
      expect(await db.quoteRevision.findFirst({where:{tenantId, quoteId:quote.id,version:5}})).toMatchObject({
        status:'CONVERTED', reason:'quote.converted_to_order', snapshot:{orderNumber:order.orderNumber},
      });
      expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'quote.converted_to_order' } })).toBe(1);
      const ctx = createTestEngineContext({ audit: { actor, source: 'api', requestId: 'cancel' } });
      expect(await db.outboxMessage.count({where:{tenantId,eventType:'subscription.created'}})).toBe(1);
      const sub = await db.subscription.findFirstOrThrow({where:{tenantId}});
      expect(sub.quantity).toBe(2);
      expect(sub.arr.toString()).toBe('400');
      await expect(commercial.cancelOrder(ctx, order.id, 'Premature')).rejects.toThrow('linked subscription');
      const billing = Fastify();
      billing.addHook('onRequest',async request=>{request.user={tenantId,sub:actor.userId,permissions:['invoices:update']} as never;});
      await registerSubscriptionsRoutes(billing,db);
      try {
        const cancel=()=>billing.inject({method:'POST',url:'/api/v1/subscriptions/'+sub.id+'/cancel',payload:{reason:'Reissue'}});
        for (const response of await Promise.all([cancel(),cancel()])) expect(response.statusCode,response.body).toBe(200);
        expect(await db.outboxMessage.count({where:{tenantId,eventType:'subscription.cancelled'}})).toBe(1);
      } finally { await billing.close(); }
      await Promise.all(['Reissue with a new accepted revision', 'Retry'].map(reason =>
        commercial.cancelOrder(ctx, order.id, reason)));
      expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'order.cancelled' } })).toBe(1);
      await expect(convert('premature')).rejects.toThrow(/accepted/);
      expect(await db.cpqTransitionLedger.findFirst({
        where: { tenantId, entityId: quote.id, idempotencyKey: 'premature' },
      })).toMatchObject({ status: 'FAILED', error: { message: expect.stringMatching(/accepted/) } });
      await expect(convert('premature')).rejects.toThrow(/previously failed/);
      // A cancellation alone cannot authorize a replacement. Seed a fresh acceptance.
      await db.quote.update({ where: { id: quote.id, tenantId }, data: { version: 6, status: 'ACCEPTED',lineItems:[{productId:'replacement-item',quantity:1,unitPrice:100}] } });
      await db.quoteRevision.create({ data: {
        tenantId, quoteId: quote.id, version: 6, status: 'ACCEPTED', reason: 'new acceptance', snapshot: {},
      } });
      await db.cpqTransitionLedger.create({ data: {
        tenantId, entity: 'quote', entityId: quote.id, action: 'CONVERT_TO_ORDER',
        idempotencyKey: 'replacement', status: 'STARTED',
      } });
      const [replacement, same] = await Promise.all([convert('replacement'), convert('replacement')]);
      expect(same.id).toBe(replacement.id);
      expect(replacement.id).not.toBe(order.id);
      expect((await convert('replacement')).id).toBe(replacement.id);
      expect((await convert(winner === 0 ? 'one' : 'two')).id).toBe(order.id);
      expect(await db.salesOrder.count({ where: { tenantId, status: { not: 'CANCELLED' } } })).toBe(1);
      expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'quote.converted_to_order' } })).toBe(2);

      const app = Fastify();
      vi.stubEnv('INTERNAL_SERVICE_TOKEN', randomUUID());
      try {
        await registerInternalRatesRoutes(app, db);
        const invoice = await db.invoice.create({ data: {
          tenantId, orderId: replacement.id, accountId: 'buyer', invoiceNumber: 'QA-I', status: 'PAID',
          currency: 'USD', total: '100', subtotal: '100', paidAmount: '95', withholdingAmount: '5',
        } });
        const read = async (tenant: string) => {
          const response = await app.inject({
            method: 'GET', url: '/api/v1/internal/rates/commission-receipts?invoiceId=' + invoice.id,
            headers: { 'x-service-token': process.env.INTERNAL_SERVICE_TOKEN!, 'x-tenant-id': tenant },
          });
          expect(response.statusCode).toBe(200);
          return response.json().data;
        };
        expect(await read(randomUUID())).toBeNull();
        expect((await read(tenantId)).settled).toEqual({});
        const receipt = { tenantId, invoiceId: invoice.id, method: 'OTHER' as const, status: 'COMPLETED' as const };
        await db.payment.create({ data: { ...receipt, currency: 'USD', amount: '80' } });
        expect((await read(tenantId)).settled).toEqual({});
        await db.payment.create({ data: { ...receipt, currency: 'USD', amount: '15' } });
        expect((await read(tenantId)).settled).toEqual({ USD: '95.00' });
        // A historical PAID status alone must never override an explicit void.
        await db.invoice.update({ where: { tenantId, id: invoice.id }, data: { voidedAt: new Date() } });
        expect((await read(tenantId)).settled).toEqual({});
        await db.invoice.update({ where: { tenantId, id: invoice.id }, data: { voidedAt: null } });
        await db.payment.create({ data: { ...receipt, currency: 'EUR', amount: '1' } });
        expect((await read(tenantId)).settled).toEqual({});
      } finally {
        vi.unstubAllEnvs();
        await app.close();
      }
    });
  } finally {
    await raw.$disconnect();
  }
}, 30_000);
