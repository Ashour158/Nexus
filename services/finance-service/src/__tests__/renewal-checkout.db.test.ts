import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTestEngineContext } from '@nexus/domain-core';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createQuotesService } from '../services/quotes.service.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { createFulfillmentService } from '../services/fulfillment.service.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';
import { generateRenewal } from '../services/renewal-quotes.service.js';
import { policyId, policyTrigger } from '../services/commercial-policy.js';
import { advanceMilestone } from '../consumers/commercial-milestones.consumer.js';
import { registerInternalPortalRoutes } from '../routes/internal-portal.routes.js';
import { registerScheduleRoutes } from '../routes/schedules.routes.js';
import { createContractsService } from '../services/contracts.service.js';

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL ?? process.env.NEXUS_TEST_FINANCE_DATABASE_URL;
it.skipIf(!url).each([true, false])('checks out a taxed renewal, recovers acceptance and drafts once after fulfillment (signature %s)', async signature => {
  const target = new URL(url!);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) ||
      !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(target.pathname)) {
    throw new Error('Expected isolated loopback database');
  }
  const tenantId = randomUUID(), where = { tenantId }, accountId = randomUUID(), contactId = randomUUID();
  const raw = new PrismaClient({ datasources: { db: { url: url! } } });
  let interrupt = true;
  const delegate = raw.$extends({ query: { outboxMessage: {
    async create({ args, query }) {
      if (interrupt && args.data.eventType === 'quote.accepted') {
        interrupt = false;
        throw new Error('Interrupted buyer event');
      }
      return query(args);
    },
  } } });
  const db = createTenantScopedClient(delegate, { onMissingTenant: 'throw' }) as unknown as FinancePrisma;
  const portal = Fastify(), peers = Fastify(), operations = Fastify();
  const actor = { userId: 'rep', tenantId, roles: ['sales_rep'], permissions: ['quotes:update', 'quotes:send'] };
  const ctx = { ...createTestEngineContext({ audit: { actor, source: 'api', requestId: randomUUID() } }), now: new Date() };
  const producer = { publish: vi.fn() } as never;
  const quotes = createQuotesService(db, producer);
  const commercial = createCommercialRecordsUseCase({
    prisma: db, producer, quotes, discountRequests: {} as never, pricingEngine: {} as never, checkDiscountApproval: vi.fn(),
  });
  const token = randomUUID(), email = 'buyer@example.test';
  const customer = { acceptedBy: 'portal-user:synthetic', accountId, contactId, email };
  const headers = { 'x-service-token': token, 'x-tenant-id': tenantId };
  try {
    // Only CRM directory and approval request routing are synthetic HTTP peers.
    peers.addHook('onRequest', async req => {
      expect(req.headers['x-service-token']).toBe(token);
      expect(req.headers['x-tenant-id']).toBe(tenantId);
    });
    peers.get('/api/v1/internal/accounts/' + accountId, async () => ({ data: { id: accountId, name: 'Buyer Co' } }));
    peers.get('/api/v1/internal/contacts/' + contactId, async () => ({ data: { id: contactId, accountId, email } }));
    peers.post('/api/v1/internal/approval/requests', async req => {
      expect(req.body).toMatchObject({ requestedBy: 'rep', data: { accountId, amountExact: '115.5' } });
      return { success: true, data: { id: 'review' } };
    });
    const base = await peers.listen({ host: '127.0.0.1', port: 0 });
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', token);
    vi.stubEnv('CRM_SERVICE_URL', base);
    vi.stubEnv('APPROVAL_SERVICE_URL', base);
    await registerInternalPortalRoutes(portal, db, producer);
    operations.addHook('onRequest', async req => {
      req.user = { tenantId, sub: 'rep', permissions: ['contracts:read', 'contracts:update', 'contracts:create', 'quotes:read'] } as never;
    });
    await registerScheduleRoutes(operations, db);
    await runInTenantScope({ tenantId }, async () => {
      const zone = await db.taxZone.create({ data: { tenantId, name: 'Fixture' } });
      await db.taxRate.create({ data: { tenantId, zoneId: zone.id, rate: 0.05, code: 'TEST', name: 'Test rate' } });
      await db.account.create({ data: { tenantId, id: accountId, taxZoneId: zone.id } });
      await db.accountCreditProfile.create({ data: { tenantId, accountId, currency: 'USD', creditLimit: '1000' } });
      await db.legalEntity.create({ data: { tenantId, code: 'LAB', legalName: 'Pilot & Co', taxRegistrationNo: 'TEST', isDefault: true } });
      await db.quoteTemplate.create({ data: { tenantId, name: 'Customer renewal', isDefault: true, storageKey: 'renewal',
        status: 'ACTIVE', body: '<h1>Annual plan {{quoteNumber}}</h1>{{lineItems}}<p>{{currency}} {{total}}</p><p>{{terms}}</p>' } });
      const actions = { winDeal: true, createOrder: true, draftInvoice: true };
      await db.quoteAutomationRule.create({ data: { tenantId, id: policyId(tenantId), name: 'Automation', trigger: policyTrigger, actions } });
      const contract = await db.contract.create({ data: { tenantId, accountId, contractNumber: 'CTR-01', name: 'Service',
        ownerId: 'rep', renewalDealId: 'deal', totalValue: '100', annualUpliftPct: 10, terms: 'Visit within 24 hours',
        status: 'ACTIVE', currency: 'USD', endDate: new Date(Date.now() + 7 * 86400000) } });
      const draft = await generateRenewal(db, tenantId, 'rep', contract.id);
      const { id } = draft;
      expect(draft.total.toFixed(2)).toBe('115.50');
      await quotes.updateQuote(tenantId, id, { contactId }, 'rep');
      const pending = await commercial.submitQuoteForApproval(ctx, id, {});
      expect(pending.status).toBe('PENDING_APPROVAL');
      await expect(commercial.approveQuoteFromApproval(ctx, id, { approvalRequestId: 'review', approvedById: 'rep' }))
        .rejects.toThrow(/independent/);
      const approved = await commercial.approveQuoteFromApproval(ctx, id, { approvalRequestId: 'review', approvedById: 'manager' });
      expect(approved.status).toBe('APPROVED');
      const doc = await commercial.renderQuoteDocument(ctx, id, { format: 'DOCX' });
      expect(doc.renderedHtml).toContain('Pilot &amp; Co');
      expect(doc.renderedHtml).toContain('Visit within 24 hours');
      expect(Buffer.from(doc.contentBase64!, 'base64').subarray(0, 2).toString()).toBe('PK');
      const sent = await commercial.sendQuote(ctx, id, { approvedQuoteVersion: approved.version });
      if (signature) await commercial.sendQuoteForSignature(ctx, id, {
        provider: 'INTERNAL', recipientEmail: email, recipientName: 'Pilot Buyer', documentId: doc.id,
      });
      const checkout = (version: number, buyer = customer) => portal.inject({
        method: 'POST', url: '/api/v1/internal/quotes/' + id + '/accept', headers, payload: { ...buyer, version },
      });
      expect((await checkout(sent.version, { ...customer, contactId: randomUUID() })).statusCode).toBe(404);
      expect((await checkout(sent.version - 1)).statusCode).toBe(409);
      expect((await checkout(sent.version)).statusCode).toBe(500);
      expect(interrupt).toBe(false);
      expect((await db.quote.findFirstOrThrow({ where: { tenantId, id } })).status).toBe('SENT');
      expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'quote.signed' } })).toBe(0);
      expect(await db.salesOrder.count({ where })).toBe(0);
      const accepted = await checkout(sent.version);
      expect(accepted.statusCode, accepted.body).toBe(200);
      const order = await db.salesOrder.findFirstOrThrow({ where: { tenantId, quoteId: id } });
      const result = { status: 'CONVERTED', orderId: order.id, orderNumber: order.orderNumber };
      expect(accepted.json().data).toMatchObject(result);
      expect((await checkout(sent.version + 2)).json().data).toMatchObject(result);
      expect(await db.salesOrder.count({ where })).toBe(1);
      expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'quote.signed' } })).toBe(signature ? 1 : 0);
      const events = await db.outboxMessage.findMany({ where: { tenantId, eventType: 'quote.accepted' } });
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({ quoteId: id, acceptedVersion: sent.version + 1,
        dealId: 'deal', milestones: actions, netAmount: 110, total: 115.5 });
      await createFulfillmentService(db, producer).createFulfillment(ctx, order.id, { deliveredQtyByLine: { [contract.id]: 1 } });
      expect((await db.salesOrder.findFirstOrThrow({ where })).status).toBe('FULFILLED');
      const conversion = await db.outboxMessage.findFirstOrThrow({ where: { tenantId, eventType: 'quote.converted_to_order' } });
      const invoices = createInvoicesService(db, producer);
      const deliver = () => advanceMilestone(db, {
        tenantId, eventId: conversion.id, source: 'finance-service', type: 'quote.converted_to_order',
        payload: conversion.payload as { orderId: string; accountId: string; draftInvoice: boolean },
      }, vi.fn(), orderId => invoices.createInvoiceFromOrder(tenantId, orderId, {}, 'commercial-automation'));
      await Promise.all([deliver(), deliver()]);
      await deliver();
      const rows = await db.invoice.findMany({ where });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'DRAFT', orderId: order.id, quoteId: id });
      expect(rows[0].taxAmount.toFixed(2)).toBe('5.50');
      expect(rows[0].total.toFixed(2)).toBe('115.50');

      const next = () => operations.inject({ method: 'POST',
        url: '/api/v1/contracts/' + contract.id + '/renewal-handoff',
        payload: { quoteId: id, expectedVersion: sent.version + 2 },
      });
      const contracts = createContractsService(db);
      await expect(contracts.prepareNextContract(tenantId, 'rep', contract.id, id, sent.version + 2, ['peer']))
        .rejects.toThrow(/not found/i);
      await expect(contracts.prepareNextContract(tenantId, 'rep', contract.id, id, sent.version + 1))
        .rejects.toThrow(/reviewed/);
      const [a, b] = await Promise.all([next(), next()]);
      expect(a.statusCode, a.body).toBe(200);
      expect(b.statusCode, b.body).toBe(200);
      const draftId = a.json().data.id;
      expect(b.json().data.id).toBe(draftId);
      const term = await db.contract.findFirstOrThrow({ where: { tenantId, id: draftId } });
      expect(term).toMatchObject({ status: 'DRAFT', ownerId: 'rep', terms: contract.terms, startDate: contract.endDate });
      expect(term.totalValue.toString()).toBe('110');
      expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'contract.created' } })).toBe(1);
      await expect(contracts.updateContract(tenantId, draftId, { totalValue: 90 })).rejects.toThrow(/order terms/);
      await expect(contracts.signContract(tenantId, draftId, { signedById: 'rep', expectedVersion: term.version })).rejects.toThrow(/different/);
      if (signature) {
        await db.salesOrder.update({ where: { tenantId, id: order.id }, data: { status: 'CANCELLED' } });
        await expect(contracts.signContract(tenantId, draftId, { signedById: 'finance', expectedVersion: term.version })).rejects.toThrow(/Reconcile/);
        expect((await checkout(sent.version + 2)).statusCode).toBe(409);
      } else {
        expect((await contracts.signContract(tenantId, draftId, { signedById: 'finance', expectedVersion: term.version })).status).toBe('ACTIVE');
        expect(await db.outboxMessage.count({ where: { tenantId, eventType: 'contract.signed' } })).toBe(1);
        expect((await next()).json().data).toMatchObject({ id: draftId, status: 'ACTIVE' });
      }
      expect((await db.contract.findFirstOrThrow({ where: { tenantId, id: contract.id } })).endDate).toEqual(contract.endDate);
    });
  } finally {
    await portal.close();
    await operations.close();
    await peers.close();
    vi.unstubAllEnvs();
    await raw.outboxMessage.deleteMany({ where });
    await raw.cpqTransitionLedger.deleteMany({ where });
    await raw.invoice.deleteMany({ where });
    await raw.orderFulfillment.deleteMany({ where });
    await raw.salesOrder.deleteMany({ where });
    await raw.quoteESignEnvelope.deleteMany({ where });
    await raw.quoteDocument.deleteMany({ where });
    await raw.quote.deleteMany({ where });
    await raw.quoteNumberConfig.deleteMany({ where });
    await raw.quoteTemplate.deleteMany({ where });
    await raw.quoteAutomationRule.deleteMany({ where });
    await raw.contract.deleteMany({ where });
    await raw.documentSequence.deleteMany({ where });
    await raw.accountCreditProfile.deleteMany({ where });
    await raw.legalEntity.deleteMany({ where });
    await raw.account.deleteMany({ where });
    await raw.taxZone.deleteMany({ where });
    await raw.$disconnect();
  }
}, 45000);
