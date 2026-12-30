import Fastify from 'fastify';
import { registerOrdersRoutes } from '../routes/orders.routes.js';
import { registerQuotesRoutes } from '../routes/quotes.routes.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { createSchedule, processOrderMilestones, readSchedule, runDueMilestones } from '../services/payment-schedules.service.js';
import { coTermSubscription, generateRenewal, saveRenewalTerms } from '../services/renewal-quotes.service.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { sweepWorkspace } from '../workers/settlement.worker.js';

vi.mock('@nexus/service-utils', async load => ({
  ...await load<typeof import('@nexus/service-utils')>(),
  callInternalService: async (input: { method?: string; path: string }) => {
    if (input.path.includes('/internal/accounts/')) return { data: { creditLimit: null } };
    return input.method === 'POST' ? { data: { id: 'approval-1' } } : { data: { data: [] } };
  },
}));

const url = process.env.COMMERCIAL_TEST_FINANCE_URL ?? process.env.FINANCE_TEST_DATABASE_URL;
function isolatedDb() {
  const target = new URL(url!);
  if (!/^postgres(ql)?:$/.test(target.protocol) || !['127.0.0.1', 'localhost'].includes(target.hostname) ||
      !/^\/(qa_|codex_|test_|nexus_suite_finance_service$|nexus_finance$)/.test(target.pathname) || [...target.searchParams.keys()].some(k => k !== 'connection_limit')) {
    throw new Error('Expected isolated local finance QA database');
  }
  return new PrismaClient({ datasources: { db: { url: url! } } });
}

async function cleanup(raw: PrismaClient, tenantId: string) {
  const where = { tenantId };
  try {
    await raw.$transaction([
      raw.outboxMessage.deleteMany({ where }), raw.cpqTransitionLedger.deleteMany({ where }),
      raw.invoice.deleteMany({ where }), raw.paymentMilestone.deleteMany({ where }),
      raw.paymentSchedule.deleteMany({ where }), raw.salesOrder.deleteMany({ where }),
      raw.quoteRevision.deleteMany({ where }), raw.quote.deleteMany({ where }),
      raw.quoteNumberConfig.deleteMany({ where }),
      raw.subscription.deleteMany({ where }), raw.product.deleteMany({ where }),
      raw.contract.deleteMany({ where }), raw.documentSequence.deleteMany({ where }),
      raw.creditHoldRecord.deleteMany({ where }), raw.accountCreditProfile.deleteMany({ where }),
    ]);
  } finally { await raw.$disconnect(); }
}

describe.skipIf(!url)('Schedules and renewals on isolated PostgreSQL', () => {
  it('pages the authorized deal ledger with stable ties, exact currency and tenant separation', async () => {
    const raw = isolatedDb(), db = raw as unknown as FinancePrisma;
    const tenantId = randomUUID(), otherTenant = randomUUID();
    const app = Fastify();
    const dealId = 'c' + randomUUID().replaceAll('-', '');
    const linked = Array.from({ length: 51 }, (_, i) => ({
      id: randomUUID(), accountId: 'account', ownerId: 'rep', tenantId, dealId, name: 'Line ' + i,
      createdAt: new Date('2026-06-22T00:00:00Z'), total: '12.345', currency: 'KWD',
    }));
    const batch = [...linked,
      { ...linked[0], id: randomUUID(), tenantId: otherTenant },
      { ...linked[0], id: randomUUID(), dealId: 'different' },
    ];
    try {
      await raw.quote.createMany({ data: batch.map(row => ({ ...row, quoteNumber: 'Q' + row.id, version: 3 })) });
      await raw.salesOrder.createMany({ data: batch.map(row => ({ ...row, orderNumber: 'SO' + row.id })) });
      app.addHook('preHandler', async req => {
        Object.assign(req, { user: { tenantId, sub: 'rep', roles: [],
          permissions: req.headers['x-test-denied'] ? [] : ['quotes:read'] } });
      });
      const producer = { publish: vi.fn() } as never;
      await registerOrdersRoutes(app, db, producer);
      await registerQuotesRoutes(app, db, producer);
      for (const kind of ['orders', 'quotes']) {
        const path = '/api/v1/' + kind;
        const list = path + '?dealId=' + dealId + '&limit=50&page=';
        const ids = [];
        for (const page of [1, 2]) {
          const response = await app.inject({ method: 'GET', url: list + page });
          expect(response.statusCode).toBe(200);
          const result = response.json().data;
          expect(result.total).toBe(51);
          expect(result.data).toHaveLength(page === 1 ? 50 : 1);
          for (const row of result.data) {
            expect(row).toMatchObject({ dealId, tenantId, currency: 'KWD', total: '12.345' });
            if (kind === 'quotes') expect(row.version).toBe(3);
            ids.push(row.id);
          }
        }
        expect(ids).toEqual(linked.map(row => row.id).sort());
        const last = await app.inject({ method: 'GET', url: path + '/' + ids.at(-1) });
        expect(last.json().data.id).toBe(ids.at(-1));
        const denied = await app.inject({ method: 'GET', url: list + 1, headers: { 'x-test-denied': '1' } });
        expect(denied.statusCode).toBe(403);
      }
    } finally {
      await app.close();
      await cleanup(raw, tenantId);
      await cleanup(raw, otherTenant);
    }
  });

  it('binds a quote to a confirmed order, bills only due parts and replays concurrent ticks once', async () => {
    const raw = isolatedDb(), db = raw as unknown as FinancePrisma;
    const tenantId = randomUUID(), accountId = randomUUID(), ownerId = randomUUID();
    const doc = { tenantId, accountId, ownerId, name: 'Example', currency: 'USD', total: '110.01',
      subtotal: '108.01', taxAmount: '10.00', discountAmount: '8.00' };
    const now = new Date('2027-01-01T00:00:00Z');
    try {
      await raw.accountCreditProfile.create({ data: { tenantId, accountId } });
      const quote = await raw.quote.create({ data: { ...doc, dealId: 'deal', quoteNumber: 'Q' } });
      await createSchedule(db, tenantId, ownerId, 'quote', quote.id, { milestones: [
        { label: 'Acceptance', trigger: 'ON_ACCEPTANCE', percentage: '30' },
        { label: 'Delivery', trigger: 'ON_DELIVERY', percentage: '40' },
        { label: 'Final', trigger: 'NET_30_ACCEPTANCE', percentage: '30' },
      ] });
      expect(await readSchedule(db, 'other', 'quote', quote.id)).toBeNull();
      const order = await raw.salesOrder.create({ data: {
        ...doc, quoteId: quote.id, status: 'CONFIRMED', orderedAt: new Date('2026-12-01'), orderNumber: 'SO',
      } });
      const fire = (trigger: 'ON_ACCEPTANCE' | 'ON_DELIVERY') => raw.$transaction(tx =>
        processOrderMilestones(tx, tenantId, order.id, ownerId, trigger, now));
      const where = { tenantId, orderId: order.id };
      await fire('ON_ACCEPTANCE');
      expect(await raw.invoice.count({ where })).toBe(1);
      const first = await raw.invoice.findFirstOrThrow({ where });
      await raw.accountCreditProfile.updateMany({ where: { tenantId }, data: { creditLimit: '80' } });
      await expect(createInvoicesService(db, {} as never).sendInvoice(tenantId, first.id, ownerId))
        .rejects.toMatchObject({ code: 'CREDIT_HOLD' });
      const hold = await raw.creditHoldRecord.findFirstOrThrow({ where: { tenantId } });
      expect(hold.exposureSnapshot).toMatchObject({ projectedExposure: '110.01', pendingOrdersBalance: '77.01' });
      await raw.accountCreditProfile.updateMany({ where: { tenantId }, data: { holdStatus: 'ACTIVE', creditLimit: '111' } });
      await fire('ON_DELIVERY');
      await fire('ON_DELIVERY');
      await runDueMilestones(db, tenantId, order.id, ownerId, new Date('2027-01-30'));
      expect(await raw.invoice.count({ where })).toBe(2);
      const tick = () => runDueMilestones(db, tenantId, order.id, ownerId, new Date('2027-01-31'));
      const pending = await readSchedule(db, tenantId, 'order', order.id);
      expect(pending?.milestones.filter(row => !row.invoiceId)).toHaveLength(1);
      await Promise.all([tick(), tick()]);
      // A delayed worker already read this snapshot before either transaction committed.
      // Only the first read is stale. Credit, invoicing and the final read use PostgreSQL.
      const read = vi.spyOn(raw.paymentSchedule, 'findFirst').mockResolvedValueOnce(pending);
      try { await tick(); } finally { read.mockRestore(); }
      expect(await raw.creditHoldRecord.count({ where: { tenantId } })).toBe(1);
      expect(await raw.accountCreditProfile.findFirstOrThrow({ where: { tenantId } }))
        .toMatchObject({ holdStatus: 'ACTIVE' });
      const totals = await raw.invoice.aggregate({ where, _count: true,
        _sum: { total: true, subtotal: true, discountAmount: true, taxAmount: true } });
      expect(totals._count).toBe(3);
      for (const field of ['total', 'subtotal', 'discountAmount', 'taxAmount'] as const) {
        expect(totals._sum[field]?.toFixed(2)).toBe(doc[field]);
      }
      expect(await raw.outboxMessage.count({ where: { tenantId, eventType: 'milestone.due' } })).toBe(3);
    } finally { await cleanup(raw, tenantId); }
  }, 30000);

  it('verifies the deal, co-terms add-ons and drafts exactly one uplifted renewal at the notice boundary', async () => {
    const raw = isolatedDb(), db = raw as unknown as FinancePrisma;
    const tenantId = randomUUID(), accountId = randomUUID(), ownerId = randomUUID();
    const startDate = new Date('2027-01-01'), endDate = new Date('2028-01-01');
    const dealId = 'cjld2cjxh0000qzrmn831i7rn';
    const logger = { warn: vi.fn() };
    try {
      const contract = await raw.contract.create({ data: { tenantId, accountId, ownerId,
        name: 'Annual', contractNumber: 'C', totalValue: '1000', currency: 'USD', status: 'ACTIVE',
        startDate, endDate, renewalTermDays: 365 } });
      const product = await raw.product.create({ data: { tenantId, sku: 'S', name: 'Seat', listPrice: '365' } });
      const input = { productId: product.id, planName: 'Seat', quantity: 1, unitPrice: '365', billingPeriod: 'ANNUAL' as const,
        effectiveDate: '2027-07-01T00:00:00Z', billingPeriodStart: startDate.toISOString() };
      const added = await coTermSubscription(db, tenantId, ownerId, contract.id, input);
      expect(added.charge).toBe('184.00');
      expect(added.subscription.endDate).toEqual(endDate);
      const upgrade = await coTermSubscription(db, tenantId, ownerId, contract.id, { ...input, quantity: 2 });
      expect(upgrade.charge).toBe('184.00');
      const extra = await raw.product.create({ data: { tenantId, sku: 'M', name: 'Monthly', listPrice: '100' } });
      const monthly = await coTermSubscription(db, tenantId, ownerId, contract.id, {
        ...input, productId: extra.id, unitPrice: '100', billingPeriod: 'MONTHLY',
      });
      expect(monthly.charge).toBe('600.00');
      const terms = { dealId, autoRenew: true, annualUpliftPct: '5.00', renewalNoticeDays: 30 };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: { id: dealId, tenantId, accountId: 'wrong' } }))
        .mockResolvedValueOnce(Response.json({ success: true, data: { id: dealId, tenantId, accountId } })));
      await expect(saveRenewalTerms(db, tenantId, ownerId, contract.id, terms, 'Bearer qa')).rejects.toThrow('another account');
      await saveRenewalTerms(db, tenantId, ownerId, contract.id, terms, 'Bearer qa');
      await sweepWorkspace(db, tenantId, logger, new Date('2027-12-01'));
      expect(await raw.quote.count({ where: { tenantId } })).toBe(0);
      const due = new Date('2027-12-02');
      await Promise.all([sweepWorkspace(db, tenantId, logger, due), sweepWorkspace(db, tenantId, logger, due)]);
      expect(logger.warn).not.toHaveBeenCalled();
      const renewal = await generateRenewal(db, tenantId, ownerId, contract.id, due);
      expect(renewal.status).toBe('DRAFT');
      expect(renewal.lineItems).toMatchObject([{ productName: contract.name, total: '3076.50' }]);
      expect(renewal.total.toFixed(2)).toBe('3076.50');
      expect(await raw.quote.count({ where: { tenantId } })).toBe(1);
      expect(await raw.outboxMessage.count({ where: { tenantId, eventType: 'contract.renewing' } })).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      await cleanup(raw, tenantId);
    }
  }, 30000);
});
