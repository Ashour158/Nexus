import { approveServiceBilling } from '../services/service-estimates.js';
import { dispatchAssets } from '../workers/desk-assets.worker.js';
import { createHmac, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTestEngineContext } from '@nexus/domain-core';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createQuotesService } from '../services/quotes.service.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { createFulfillmentService } from '../services/fulfillment.service.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';
import { evaluateCreditExposure } from '../lib/credit-exposure.js';
import { checkBillingCurrency, Money, precision } from '../lib/settlement-engine.js';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_FINANCE_DATABASE_URL;
it.skipIf(!url).each(['KWD', 'OMR', 'BHD', 'JPY', 'KRW', 'USD'])(
  'reconciles partial shipment, cash, taxed credit and reversal in %s', async currency => {
    const target = new URL(url!);
    if (!['127.0.0.1', 'localhost'].includes(target.hostname) ||
        !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(target.pathname)) {
      throw new Error('Expected isolated local database');
    }
    const raw = new PrismaClient({ datasources: { db: { url: url! } } });
    const tenantId = randomUUID(), where = { tenantId }, accountId = randomUUID();
    const db = createTenantScopedClient(raw, { onMissingTenant: 'throw' }) as FinancePrisma;
    const actor = { userId: randomUUID(), tenantId, roles: ['admin'], permissions: ['*'] };
    const ctx = createTestEngineContext({ audit: { actor, source: 'api', requestId: randomUUID() } });
    const producer = { publish: vi.fn() } as never;
    const invoices = createInvoicesService(db, producer);
    const quotes = createQuotesService(db, producer);
    const delivery = createFulfillmentService(db, producer);
    const commercial = createCommercialRecordsUseCase({
      prisma: db, producer, quotes, discountRequests: {} as never, pricingEngine: {} as never, checkDiscountApproval: vi.fn(),
    });
    vi.stubEnv('NEXUS_FINANCE_LEDGER_CURRENCIES', currency);
    const digits = precision(currency);
    const value = (minor: number) => minor / (10 ** digits);
    const exact = (minor: number) => new Money(minor).div(10 ** digits).toFixed(digits);
    try {
      await runInTenantScope({ tenantId }, async () => {
        if (digits !== 2) expect(() => checkBillingCurrency(currency)).toThrow();
        const profile = await db.accountCreditProfile.create({ data: { tenantId, accountId, currency, creditLimit: 1000000 } });
        const base = { productId: 'same', productName: 'Plan', listPrice: value(12345) };
        const items = [{ ...base, quantity: 2, unitPrice: value(12340), discountPercent: 5 / 123.45,
          discountAmount: value(5), taxPercent: 10, taxAmount: value(2468), total: value(24680) },
          { ...base, quantity: 4, unitPrice: value(12345), discountPercent: 0, discountAmount: 0,
            taxPercent: 0, taxAmount: 0, total: value(49380) }];
        const deskSource = { caseId: 'case-one', pairId: 'verified', epoch: 3, deskTenantId: 'desk-unit', contactId: 'staff' };
        const quote = await quotes.createQuote(tenantId, {
          ...(currency === 'OMR' && { deskSource, coverageRevision:'a'.repeat(64), serviceTicketId: 'desk:desk-unit:case-one', contactId: 'staff' }),
          ...(currency === 'KWD' && { serviceTicketId: 'cticket123456789012345678' }),
          name: 'Order test', items, currency, dealId: 'deal', accountId, ownerId: actor.userId, customFields: {},
        } as never, { items, approvalRequired: false, approvalReasons: [] } as never);
        expect(quote.total.toFixed(digits)).toBe(exact(76528));
        const persisted = await db.quoteLine.findFirstOrThrow({ where: { tenantId, quoteId: quote.id, sortOrder: 0 } });
        expect(persisted.listPrice?.toFixed(digits)).toBe(exact(12345));
        expect(persisted.discountAmount.toFixed(digits)).toBe(exact(10));
        await db.quote.update({ where: { tenantId, id: quote.id }, data: { status: 'ACCEPTED', version: 2, acceptedAt: ctx.now } });
        await db.quoteRevision.create({ data: { tenantId, quoteId: quote.id, version: 2, status: 'ACCEPTED', reason: 'accepted', snapshot: {} } });
        const convert = () => commercial.convertQuoteToOrder(ctx, quote.id, { idempotencyKey: 'sale' });
        const order = await convert();
        expect((await convert()).id).toBe(order.id);
        expect(await db.salesOrder.count({ where })).toBe(1);
        if (currency === 'OMR') {
          vi.stubEnv('DESK_BILLING_SECRET',randomUUID());
          vi.stubEnv('INTERNAL_SERVICE_TOKEN',randomUUID());
          const current = { ...deskSource, number:'QA-29', accountId, status:'OPEN', resolvedAt:null, updatedAt:new Date().toISOString(),
            coverage:{ state:'REVOKED', revision:'a'.repeat(64) } };
          vi.stubGlobal('fetch',vi.fn(async (url:string, opts:RequestInit) => {
            expect(url).toContain('/internal/accounts/' + accountId + '/desk/billing-check');
            expect(new Headers(opts.headers).get('x-desk-signature')).toMatch(/^[a-f0-9]{64}$/);
            return Response.json({success:true,data:current});
          }));
          await expect(invoices.orderAdvance(tenantId,order.id,'operator',{
            reference:'PRE-29',amount:'1.000',currency,receivedAt:new Date().toISOString()
          })).rejects.toThrow(/warranty/);
          const deliver = () => delivery.createFulfillment(ctx,order.id,{deliveredQtyByLine:{'order-line-0':1}});
          for (const state of ['APPROVED','PENDING','REVOKED']) {
            current.coverage.state = state;
            await expect(deliver()).rejects.toThrow(/warranty/);
          }
          current.coverage.state = 'REJECTED';
          current.coverage.revision = 'b'.repeat(64);
          await expect(deliver()).rejects.toThrow(/coverage changed/);
          expect(await db.orderFulfillment.count({where})).toBe(0);
          expect(await db.serviceAdvance.count({where})).toBe(0);
          current.coverage = {state:'NONE',revision:'a'.repeat(64)};
        }
        if (currency === 'OMR' || currency === 'KWD') {
          const deposit = { reference:'PRE-27', amount:'12.345',currency,receivedAt:new Date().toISOString() };
          const record = () => invoices.orderAdvance(tenantId,order.id,'operator',deposit);
          const [a,b] = await Promise.all([record(),record()]);
          expect(a.replayed).not.toBe(b.replayed);
          expect(a.advance.invoiceId).toBeNull();
          const key = a.advance.id;
          const review = (by:string) => invoices.orderDecision(tenantId,order.id,by,key,{decision:'VERIFIED',reason:'Bank matched'});
          await expect(commercial.cancelOrder(ctx, order.id, 'Waiting on bank')).rejects.toThrow(/deposits/);
          await expect(review('operator')).rejects.toThrow(/Another reviewer/);
          await review('checker');
          await expect(commercial.cancelOrder(ctx, order.id, 'Deposit held')).rejects.toThrow(/deposits/);
          if (currency === 'OMR') {
            const refundAt = new Date().toISOString();
            const refund = (refundReference='BACK-29') => invoices.orderDecision(tenantId,order.id,'operator',key,
              {decision:'REFUND_PENDING',reason:'Order adjustment',refundReference,refundAt});
            await expect(refund(deposit.reference)).rejects.toThrow(/already/);
            await refund();
            expect((await refund()).replayed).toBe(true);
            const confirm = (by:string) => invoices.orderDecision(tenantId,order.id,by,key,{decision:'REFUNDED',reason:'Bank matched'});
            await expect(confirm('operator')).rejects.toThrow(/Another reviewer/);
            const reviews = await Promise.all([confirm('checker'),confirm('checker')]);
            expect(reviews.filter(x=>x.replayed)).toHaveLength(1);
            expect(await db.outboxMessage.count({where:{tenantId,correlationId:'invoice.advance.refunded:'+key,headers:{path:['eventType'],equals:'invoice.advance.refunded'}}})).toBe(1);
          }
        }
        const deliveredQtyByLine = { 'order-line-0': 1, 'order-line-1': 2 };
        let returnEquipment: (() => Promise<void>) | undefined;
        if (currency === 'KWD') {
          const pair = { pairId: 'confirmed', epoch: 1, crmTenantId: tenantId, deskTenantId: 'desk',
            deskOrigin: 'https://assets.example.test', secret: randomUUID(), expiresAt: new Date(Date.now() + 600000).toISOString(),
            links: [{ accountId, confirmed: true, crmActors: [actor.userId], scopes: ['units'] }] };
          vi.stubEnv('NEXUS_DESK_ASSETS', JSON.stringify([pair]));
          const unit = { warrantyUntil: '2099-12-31T23:59:59.000Z', maintenanceIntervalDays: 90, lineId: 'order-line-0', manufacturer: 'Example', site: 'Site A', serialNumber: 'x01' };
          const accept = () => delivery.createFulfillment(ctx, order.id, { deliveredQtyByLine, units: [unit] });
          await expect(delivery.createFulfillment(ctx, order.id, {
            deliveredQtyByLine, units: [{ ...unit, lineId: 'order-line-1' }],
          })).rejects.toThrow(/one serial/);
          await expect(delivery.createFulfillment(ctx, order.id, {
            deliveredQtyByLine, units: [{ ...unit, lineId: 'missing' }],
          })).rejects.toThrow(/unambiguous/);
          const [a, b] = await Promise.all([accept(), accept()]);
          expect(b.fulfillment.id).toBe(a.fulfillment.id);
          expect(await db.deliveredUnit.count({ where })).toBe(1);
          expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'order.units.accepted' } })).toBe(1);
          expect((await delivery.listFulfillments(ctx, order.id)).fulfillments[0].units[0])
            .toMatchObject({ serialNumber: 'X01', site: 'Site A', acceptedById: actor.userId });
          await expect(delivery.updateFulfillment(ctx, a.fulfillment.id, { status: 'CANCELLED' })).rejects.toThrow(/rewritten/);
          await expect(delivery.createFulfillment(ctx, order.id, {
            deliveredQtyByLine, units: [{ ...unit, serialNumber: 'X01', site: 'Site B' }],
          })).rejects.toThrow(/already registered/);
          const first = await db.deliveredUnit.findFirstOrThrow({ where });
          const received: { payload: { eventId: string; action: string }; requestId: string }[] = [];
          const send: typeof fetch = async (target, options) => {
            expect(target).toBe('https://assets.example.test/api/v1/assets/crm/units');
            const body = String(options?.body);
            const headers = new Headers(options?.headers);
            expect(headers.get('x-tenant-id')).toBe('desk');
            expect(headers.get('x-nexus-signature')).toBe(createHmac('sha256', pair.secret).update(body).digest('hex'));
            const envelope = JSON.parse(body);
            const { eventId, unitId, action } = envelope.payload;
            received.push(envelope);
            if (received.length === 1) throw new Error('lost response');
            return Response.json({ eventId, unitId, assetId: 'asset-' + unitId, status: action === 'RETURNED' ? 'RETURNED' : 'ACTIVE' });
          };
          const retry = () => db.deskUnitDispatch.updateMany({ where: { tenantId, status: 'RETRY' }, data: { nextAt: new Date(0) } });
          expect(await dispatchAssets(db, tenantId, send)).toBe(1);
          await retry();
          vi.stubEnv('NEXUS_DESK_ASSETS', JSON.stringify([{ ...pair, epoch: 2 }]));
          expect(await dispatchAssets(db, tenantId, send)).toBe(1);
          expect(received).toHaveLength(1);
          await retry();
          vi.stubEnv('NEXUS_DESK_ASSETS', JSON.stringify([pair]));
          await Promise.all([dispatchAssets(db, tenantId, send), dispatchAssets(db, tenantId, send)]);
          expect(received).toHaveLength(2);
          expect(received[1].payload).toEqual(received[0].payload);
          expect(received[1].requestId).not.toBe(received[0].requestId);
          expect(received[1].payload).toMatchObject({ action: 'ACCEPTED', warrantyUntil: unit.warrantyUntil, maintenanceIntervalDays: 90 });
          const swap = () => delivery.retireUnit(ctx, order.id, first.id, { reason: 'Faulty unit', replacementSerial: 'x02' });
          const [swapped, repeated] = await Promise.all([swap(), swap()]);
          expect(swapped.replacementId).toBe(repeated.replacementId);
          expect(swapped.replay).not.toBe(repeated.replay);
          await expect(delivery.retireUnit(ctx, order.id, first.id, { reason: 'Conflict' })).rejects.toThrow(/already been/);
          expect(await dispatchAssets(db, tenantId, send)).toBe(0);
          expect(received[2].payload).toMatchObject({ action: 'SWAPPED', replacesUnitId: first.id, serialNumber: 'X02', maintenanceIntervalDays: 90 });
          returnEquipment = async () => {
            await delivery.retireUnit(ctx, order.id, swapped.replacementId!, { reason: 'Returned to depot' });
            expect(await dispatchAssets(db, tenantId, send)).toBe(0);
            expect(received[3].payload).toMatchObject({ action: 'RETURNED', unitId: swapped.replacementId });
            expect(await db.deskUnitDispatch.count({ where: { tenantId, status: 'SENT' } })).toBe(3);
          };
        } else await delivery.createFulfillment(ctx, order.id, { deliveredQtyByLine });
        await expect(delivery.createFulfillment(ctx, order.id, { deliveredQtyByLine: { 'order-line-0': 2 } })).rejects.toThrow(/exceeds/);
        await expect(commercial.cancelOrder(ctx, order.id, 'Whole order')).rejects.toThrow(/deliveries/);
        const close = () => commercial.cancelOrder(ctx, order.id, 'Buyer reduced quantities', true);
        const [posted, replay] = await Promise.all([close(), close()]);
        expect(posted.total.toFixed(digits)).toBe(exact(38264));
        expect(replay.customFields).toMatchObject({ remainderCancellation: {
          originalTotal: String(value(76528)), changes: [{ cancelled: '1' }, { cancelled: '2' }],
        } });
        await expect(delivery.createFulfillment(ctx, order.id, { deliveredQtyByLine })).rejects.toThrow();
        expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'order.updated' } })).toBe(1);
        if (currency === 'KWD') {
          const ticket = { id: 'cticket123456789012345678', tenantId, accountId, status: 'OPEN',
            resolvedAt: null as string | null, updatedAt: ctx.now.toISOString() };
          const reviewer = randomUUID();
          const review = (id = reviewer) => approveServiceBilling(db, tenantId, order.id, id, 'Bearer caller', posted.updatedAt.toISOString());
          vi.stubGlobal('fetch', vi.fn(async (_url: string, opts: RequestInit) => {
            expect(new Headers(opts.headers).get('authorization')).toBe('Bearer caller');
            return Response.json({ data: ticket });
          }));
          await expect(invoices.createInvoiceFromOrder(tenantId, order.id)).rejects.toThrow(/independent approver/);
          await expect(review()).rejects.toThrow(/Resolve the service ticket/);
          ticket.status = 'RESOLVED';
          ticket.resolvedAt = ctx.now.toISOString();
          ticket.accountId = randomUUID();
          await expect(review()).rejects.toThrow(/same customer/);
          ticket.accountId = accountId;
          await expect(review(actor.userId)).rejects.toThrow(/different approver/);
          const evidence = await db.orderFulfillment.findFirstOrThrow({ where });
          await db.orderFulfillment.update({ where: { tenantId, id: evidence.id }, data: { deliveredQtyByLine: { 'order-line-0': 1 } } });
          await expect(review()).rejects.toThrow(/confirmed delivery/);
          await db.orderFulfillment.update({ where: { tenantId, id: evidence.id }, data: { deliveredQtyByLine } });
          const approvals = await Promise.all([review(), review()]);
          expect(approvals.map(row => row.replay).sort()).toEqual([false, true]);
          expect(await db.invoice.count({ where })).toBe(0);
          vi.unstubAllGlobals();
        }
        if (currency === 'OMR') {
          const reviewer = randomUUID();
          const review = (id = reviewer) => approveServiceBilling(db, tenantId, order.id, id, 'Bearer user', posted.updatedAt.toISOString());
          const current = { ...deskSource, coverage:{state:'NONE', revision:'a'.repeat(64)}, number: 'D-10', accountId, status: 'OPEN', resolvedAt: null as string | null, updatedAt: new Date().toISOString() };
          vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit) => {
            expect(new Headers(opts.headers).get('authorization')).toBe('Bearer user');
            expect(url).toContain('/api/v1/accounts/' + accountId + '/desk/service-case?caseId=case-one&contactId=staff');
            return Response.json({ success: true, data: current });
          }));
          await expect(invoices.createInvoiceFromOrder(tenantId, order.id)).rejects.toThrow(/independent approver/);
          await expect(review()).rejects.toThrow(/Resolve the Desk case/);
          Object.assign(current, { status: 'RESOLVED', resolvedAt: new Date().toISOString() });
          for (const key of ['epoch', 'deskTenantId', 'contactId', 'caseId', 'pairId', 'accountId'] as const) {
            const previous = current[key];
            Object.assign(current, { [key]: key === 'epoch' ? 4 : 'wrong' });
            await expect(review()).rejects.toThrow(/Desk connection changed/);
            Object.assign(current, { [key]: previous });
          }
          await expect(review(actor.userId)).rejects.toThrow(/different approver/);
          const results = await Promise.all([review(), review()]);
          expect(results.filter(x => x.replay)).toHaveLength(1);
          vi.stubEnv('DESK_BILLING_SECRET',randomUUID());
          vi.stubEnv('INTERNAL_SERVICE_TOKEN',randomUUID());
          let revoked = true;
          vi.stubGlobal('fetch', vi.fn(async (url:string, opts:RequestInit) => {
            expect(url).toContain('/internal/accounts/' + accountId + '/desk/billing-check');
            expect(new Headers(opts.headers).get('x-desk-signature')).toMatch(/^[a-f0-9]{64}$/);
            const data = { ...current, ...(revoked && {coverage:{state:'REVOKED',revision:'b'.repeat(64)}}) };
            revoked = false;
            return Response.json({success:true,data});
          }));
        }
        const invoice = await invoices.createInvoiceFromOrder(tenantId, order.id);
        expect((await invoices.createInvoiceFromOrder(tenantId, order.id)).id).toBe(invoice.id);
        expect(invoice.total.toFixed(digits)).toBe(exact(38264));
        expect(invoice.taxAmount.toFixed(digits)).toBe(exact(1234));
        if (currency === 'KWD') {
          const active = await db.deliveredUnit.findFirstOrThrow({ where: { tenantId, retiredAt: null } });
          await db.deliveredUnit.update({ where: { tenantId, id: active.id }, data: { retiredAt: ctx.now } });
          await expect(invoices.sendInvoice(tenantId, invoice.id)).rejects.toThrow(/returned units/);
          await db.deliveredUnit.update({ where: { tenantId, id: active.id }, data: { retiredAt: null } });
        }
        if (currency === 'OMR') {
          await expect(invoices.sendInvoice(tenantId,invoice.id)).rejects.toThrow(/warranty/);
          const draft = await db.invoice.findFirstOrThrow({ where: { tenantId, id: invoice.id } });
          expect(draft.status).toBe('DRAFT');
          expect(draft.sentAt).toBeNull();
          expect(draft.paidAmount?.isZero() ?? true).toBe(true);
          expect(await db.payment.count({ where: { tenantId, invoiceId: invoice.id } })).toBe(0);
          expect(await db.outboxMessage.count({ where: { tenantId, correlationId: 'invoice.sent:' + invoice.id } })).toBe(0);
        }
        if (currency === 'KWD') {
          const deposit = { reference: 'PENDING-27', amount:'12.345', currency, receivedAt:new Date().toISOString() };
          const record = () => invoices.recordAdvance(tenantId,invoice.id,'operator',deposit);
          const entries = await Promise.all([record(),record()]);
          expect(entries.map(e=>e.replayed).sort()).toEqual([false,true]);
          const key = entries[0]!.advance.id;
          const review = (by:string) => invoices.decideAdvance(tenantId,invoice.id,by,key,{decision:'VERIFIED',reason:'Bank statement matched'});
          await expect(review('operator')).rejects.toThrow(/Another reviewer/);
          await expect(invoices.recordAdvance(tenantId,invoice.id,'operator',{...deposit,amount:'10'})).rejects.toThrow();
          await expect(invoices.recordAdvance(tenantId,invoice.id,'operator',{...deposit,reference:'OVER',amount:'32'})).rejects.toThrow(/exceed/);
          await expect(invoices.sendInvoice(tenantId,invoice.id)).rejects.toThrow(/pending service deposits/);
          await invoices.decideAdvance(tenantId,invoice.id,'checker',key,{decision:'CANCELLED',reason:'Incorrect receipt'});
          expect(await db.serviceAdvance.count({where:{tenantId,invoiceId:invoice.id,status:'VERIFIED'}})).toBe(1);
          const second = await invoices.recordAdvance(tenantId,invoice.id,'operator',{...deposit,reference:'PRE-28'});
          const cancel = () => invoices.decideAdvance(tenantId,invoice.id,'checker',second.advance.id,
            {decision:'CANCELLED',reason:'Incorrect allocation'});
          await cancel();
          expect((await cancel()).replayed).toBe(true);
        }
        await invoices.sendInvoice(tenantId, invoice.id);
        const receipt = { reference: 'cash', currency, method: 'BANK_TRANSFER' as const, amount: value(12345) };
        await expect(invoices.recordPayment(tenantId, invoice.id, { ...receipt, amount: value(12345.1) })).rejects.toThrow();
        if (currency === 'KWD') {
          const applied = await db.serviceAdvance.findFirstOrThrow({where:{...where,status:'APPLIED'}});
          expect(applied.paymentId).toBeTruthy();
          // A second manual receipt must not consume this deposit again.
          await expect(invoices.recordPayment(tenantId, invoice.id, { ...receipt, reference:' pre-27 ' })).rejects.toThrow(/reserved/);
          await expect(invoices.recordPayment(tenantId, invoice.id, { ...receipt, gateway:'SERVICE_ADVANCE' })).rejects.toThrow(/on invoice issue/);
          expect((await db.payment.findFirstOrThrow({where})).amount.toString()).toEqual('12.345');
        } else {
          await invoices.recordPayment(tenantId, invoice.id, receipt);
          await invoices.recordPayment(tenantId, invoice.id, receipt);
        }
        const reconcile = async (outstanding: number) => {
          const rows = await db.invoice.findMany({ where });
          const exposure = evaluateCreditExposure(profile, { amount: '0', currency }, rows, [posted], [], ctx.now);
          expect(exposure.projectedExposure).toBe(String(value(outstanding)));
          const result = await invoices.listInvoices(tenantId, {}, { page: 1, limit: 5, sortDir: 'desc' });
          expect(result.balances).toEqual([{ currency, outstanding: exact(outstanding), collected: exact(12345) }]);
        };
        await reconcile(25919);
        await returnEquipment?.();
        const credit = await invoices.postCredit(tenantId, invoice.id, actor.userId, { reference: 'CR', lineIndex: 0, reason: 'Returned' });
        expect(credit.entry.taxAmount.toFixed(digits)).toBe(exact(1234));
        await reconcile(12345);
        await invoices.postCredit(tenantId, invoice.id, actor.userId, { reference: 'REV', reversalOf: credit.entry.id, reason: 'Cancelled return' });
        await reconcile(25919);
        expect(await db.payment.count({ where })).toBe(1);
        expect(await db.invoiceCredit.count({ where })).toBe(2);
      });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await raw.invoiceCredit.deleteMany({ where });
      await raw.serviceAdvance.deleteMany({where});
      await raw.payment.deleteMany({ where });
      await raw.invoice.deleteMany({ where });
      await raw.deskUnitDispatch.deleteMany({ where });
      await raw.deliveredUnit.deleteMany({ where });
      await raw.salesOrder.deleteMany({ where });
      await raw.serviceEstimate.deleteMany({ where });
      await raw.quote.deleteMany({ where });
      await raw.cpqTransitionLedger.deleteMany({ where });
      await raw.outboxMessage.deleteMany({ where });
      await raw.accountCreditProfile.deleteMany({ where });
      await raw.quoteNumberConfig.deleteMany({ where });
      await raw.documentSequence.deleteMany({ where });
      await raw.$disconnect();
    }
  }, 30000);
