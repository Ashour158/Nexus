import { registerQuoteDocumentRoutes } from './quote-documents.routes.js';
import { registerRFQRoutes } from './rfq.routes.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ROLE_PERMISSIONS } from '@nexus/service-utils';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import { registerCpqTransitionRoutes } from './cpq-transitions.routes.js';

function makeQuote(overrides: Record<string, unknown> = {}) {
  return {
    id: 'quote_1',
    tenantId: 'ten_test',
    quoteNumber: 'QUO-1',
    accountId: 'acct_1',
    contactId: 'contact_1',
    dealId: 'deal_1',
    ownerId: 'usr_test',
    status: 'ACCEPTED',
    approvalRequired: false,
    approvalStatus: null,
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    currency: 'USD',
    subtotal: new Prisma.Decimal(100),
    taxAmount: new Prisma.Decimal(0),
    discountAmount: new Prisma.Decimal(0),
    total: new Prisma.Decimal(100),
    lineItems: [],
    version: 1,
    ...overrides,
  };
}

function createMockPrisma(overrides: Record<string, unknown> = {}) {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    salesOrder: {
      create: vi.fn(async ({ data }) => ({ id: 'order_1', orderNumber: data.orderNumber, ...data })),
    },
    quote: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      update: vi.fn(async ({ where, data }) => makeQuote({ id: where.id, ...data })),
    },
    quoteNumberConfig: {
      upsert: vi.fn(async () => ({
        tenantId: 'ten_test',
        prefix: 'QUO',
        separator: '-',
        includeYear: true,
        padding: 5,
        nextSequence: 2,
        resetYearly: true,
        lastYear: new Date().getUTCFullYear(),
      })),
      create: vi.fn(),
      update: vi.fn(),
    },
    quoteLine: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async ({ data }) => ({ count: data.length })),
    },
    quoteRevision: {
      createMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  const db = {
    rFQ: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      count: vi.fn(async () => 0),
      findFirst: vi.fn(async () => ({
        id: 'rfq_1',
        rfqNumber: 'RFQ-1',
        tenantId: 'ten_test',
        accountId: 'acct_1',
        contactId: 'contact_1',
        dealId: 'deal_1',
        ownerId: 'usr_test',
        status: 'READY_FOR_QUOTE',
        currency: 'USD',
        lineItems: [{ productId: 'prod_1', quantity: 1, unitPrice: 100 }],
      })),
      update: vi.fn(async ({ where, data }) => ({ id: where.id, ...data })),
    },
    quote: {
      count: vi.fn(async () => 0),
      findFirst: vi.fn(async () => makeQuote()),
      update: vi.fn(async ({ where, data }) => ({ id: where.id, ...data })),
      create: vi.fn(async ({ data }) => ({ id: 'quote_created', quoteNumber: 'QUO-2', version: 1, status: 'DRAFT', total: new Prisma.Decimal(100), ...data })),
    },
    quoteRevision: {
      create: vi.fn(async ({ data }) => ({ id: 'rev_1', ...data })),
      findFirst: vi.fn(async () => ({ id: 'rev_1', quoteId: 'quote_1', version: 1, status: 'ACCEPTED' })),
    },
    quoteLine: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async ({ data }) => ({ count: data.length })),
    },
    quoteESignEnvelope: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }) => ({ id: 'env_1', ...data })),
    },
    quoteDocument: {
      findFirst: vi.fn(async () => ({ id: 'doc_1', quoteId: 'quote_1', status: 'RENDERED', checksum: 'c35b21d6ca39aa7cc3b79a705d989f1a6e88b99ab43988d74048799e3db926a3',
        renderData: { quoteVersion: 1, currency: 'USD', amount: '100.00', contactId: 'contact_1',
          checksum: 'c35b21d6ca39aa7cc3b79a705d989f1a6e88b99ab43988d74048799e3db926a3' }, contentBase64: 'cGRm' })),
    },
    product: {
      findFirst: vi.fn(async () => ({ id: 'prod_1', name: 'Product', sku: 'SKU-1', listPrice: new Prisma.Decimal(100), currency: 'USD', billingType: 'ONE_TIME' })),
      findMany: vi.fn(async () => [{
        id: 'prod_1',
        tenantId: 'ten_test',
        name: 'Product',
        sku: 'SKU-1',
        listPrice: new Prisma.Decimal(100),
        currency: 'USD',
        billingType: 'ONE_TIME',
        taxable: true,
        pricingRules: [],
        priceTiers: [],
      }]),
    },
    currency: {
      findFirst: vi.fn(async () => ({ code: 'USD' })),
    },
    vendorProduct: {
      findMany: vi.fn(async () => []),
    },
    account: {
      findFirst: vi.fn(async () => ({
        id: 'acct_1',
        tenantId: 'ten_test',
        tier: 'SMB',
        annualRevenue: new Prisma.Decimal(0),
      })),
    },
    taxRate: {
      findFirst: vi.fn(async () => null),
    },
    taxZone: {
      findFirst: vi.fn(async () => null),
    },
    promoCode: {
      findFirst: vi.fn(async () => null),
    },
    priceTier: {
      findMany: vi.fn(async () => []),
    },
    quoteTemplate: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    approvalMatrixRule: { findMany: vi.fn(async () => []) },
    paymentSchedule: { findFirst: vi.fn(async () => null) },
    quoteApprovalTier: {
      findMany: vi.fn(async () => []),
    },
    salesOrder: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => []),
    },
    discountRequest: {
      create: vi.fn(),
      findFirst: vi.fn(async () => ({
        id: 'drq_1',
        tenantId: 'ten_test',
        quoteId: 'quote_1',
        status: 'DRAFT',
        approvalRequestId: null,
        requestedById: 'usr_test',
        reasonCode: 'COMPETITIVE_MATCH',
        reasonNotes: 'Competitive offer',
        winningProbabilityIfApproved: 80,
        customFields: { quoteRevisionId: 'rev_1' },
        requestedDiscountPercent: new Prisma.Decimal(12),
        requestedDiscountAmount: new Prisma.Decimal(12),
      })),
      findMany: vi.fn(async () => []),
      update: vi.fn(async ({ where, data }) => ({ id: where.id, ...data })),
    },
    outboxMessage: {
      create: vi.fn(async ({ data }) => ({ id: 'outbox_1', ...data })),
    },
    cpqTransitionLedger: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }) => ({ id: 'ledger_1', ...data })),
      update: vi.fn(async ({ where, data }) => ({ id: where.id, ...data })),
    },
    $transaction: vi.fn(),
    ...overrides,
  };
  db.$transaction.mockImplementation(async fn => fn({
    ...tx, quote: { ...tx.quote, create: db.quote.create }, rFQ: db.rFQ,
  }));
  return db;
}

function makeProducer() {
  return {
    publish: vi.fn(async () => undefined),
  };
}

function createTestApp(prisma: ReturnType<typeof createMockPrisma>, permissions: string[] = ['*']) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 'test@example.com', roles: permissions.includes('*') ? ['ADMIN'] : ['REP'], permissions };
  });
  registerCpqTransitionRoutes(app, prisma as never, makeProducer() as never);
  return app;
}

describe('CPQ transition route', () => {
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    prisma = createMockPrisma();
  });

  it('rejects mutating transitions without an idempotency key', async () => {
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      payload: { entity: 'rfq', entityId: 'rfq_1', action: 'CONVERT_TO_QUOTE' },
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects invalid entity and action combinations', async () => {
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      payload: { entity: 'rfq', entityId: 'rfq_1', action: 'CONVERT_TO_ORDER', idempotencyKey: 'idem_1' },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.payload).error.code).toBe('BUSINESS_RULE');
  });

  it('converts reviewed RFQs through the transition contract', async () => {
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      headers: { 'x-correlation-id': 'corr_1' },
      payload: { entity: 'rfq', entityId: 'rfq_1', action: 'CONVERT_TO_QUOTE', idempotencyKey: 'idem_1' },
    });

    expect(res.statusCode, res.payload).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data).toEqual(expect.objectContaining({
      previousStatus: 'READY_FOR_QUOTE',
      nextStatus: 'CONVERTED',
      allowedNextActions: [],
      correlationId: 'corr_1',
      idempotencyKey: 'idem_1',
    }));
    expect(body.data.entitySnapshot).toEqual(expect.objectContaining({ rfqId: 'rfq_1', quoteId: 'quote_created' }));
  });

  it('refuses a stale RFQ claim before publishing the conversion', async () => {
    prisma.rFQ.updateMany.mockResolvedValueOnce({ count: 0 });
    const app = createTestApp(prisma);
    const res = await app.inject({ method: 'POST', url: '/api/v1/cpq/transitions',
      payload: { entity: 'rfq', entityId: 'rfq_1', action: 'CONVERT_TO_QUOTE', idempotencyKey: 'concurrent' } });
    expect(res.statusCode, res.body).toBe(409);
    expect(prisma.rFQ.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'rfq_1', tenantId: 'ten_test', convertedQuoteId: null, deletedAt: null }),
      data: { status: 'CONVERTED', convertedQuoteId: 'quote_created' },
    });
    expect(prisma.outboxMessage.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('submits RFQs for review through the transition contract', async () => {
    prisma = createMockPrisma({
      rFQ: {
        count: vi.fn(async () => 0),
        findFirst: vi.fn(async () => ({
          id: 'rfq_1',
          rfqNumber: 'RFQ-1',
          tenantId: 'ten_test',
          accountId: 'acct_1',
          contactId: 'contact_1',
          dealId: 'deal_1',
          ownerId: 'usr_test',
          status: 'DRAFT',
          currency: 'USD',
          lineItems: [{ productId: 'prod_1', quantity: 1, unitPrice: 100 }],
        })),
        update: vi.fn(async ({ where, data }) => ({
          id: where.id,
          rfqNumber: 'RFQ-1',
          tenantId: 'ten_test',
          accountId: 'acct_1',
          contactId: 'contact_1',
          dealId: 'deal_1',
          ownerId: 'usr_test',
          currency: 'USD',
          lineItems: [{ productId: 'prod_1', quantity: 1, unitPrice: 100 }],
          ...data,
        })),
      },
    });
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      headers: { 'x-correlation-id': 'corr_rfq_submit' },
      payload: { entity: 'rfq', entityId: 'rfq_1', action: 'SUBMIT_FOR_REVIEW', idempotencyKey: 'rfq_submit_1' },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).data).toEqual(expect.objectContaining({
      previousStatus: 'DRAFT',
      nextStatus: 'SENT',
      correlationId: 'corr_rfq_submit',
      transitionLedgerId: 'ledger_1',
    }));
    expect(prisma.rFQ.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'SENT' }),
    }));
    expect(prisma.outboxMessage.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        aggregateType: 'rfq',
        aggregateId: 'rfq_1',
        eventType: 'rfq.submitted_for_review',
      }),
    }));
  });

  it('returns the stored transition result for duplicate idempotency keys', async () => {
    prisma = createMockPrisma({
      cpqTransitionLedger: {
        findFirst: vi.fn(async () => ({
          id: 'ledger_1',
          status: 'SUCCEEDED',
          result: { rfqId: 'rfq_1', quoteId: 'quote_existing', transitionLedgerId: 'ledger_1' },
          error: null,
        })),
        create: vi.fn(),
        update: vi.fn(),
      },
    });
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      headers: { 'x-correlation-id': 'corr_dup' },
      payload: { entity: 'rfq', entityId: 'rfq_1', action: 'CONVERT_TO_QUOTE', idempotencyKey: 'idem_1' },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data.transitionLedgerId).toBe('ledger_1');
    expect(body.data.entitySnapshot).toEqual({ rfqId: 'rfq_1', quoteId: 'quote_existing', transitionLedgerId: 'ledger_1' });
    expect(prisma.quote.create).not.toHaveBeenCalled();
    expect(prisma.cpqTransitionLedger.create).not.toHaveBeenCalled();
  });

  it('stores failed transition attempts in the ledger', async () => {
    prisma = createMockPrisma({
      quote: {
        count: vi.fn(async () => 0),
        findFirst: vi.fn(async () => makeQuote({ status: 'DRAFT' })),
        update: vi.fn(),
        create: vi.fn(),
      },
    });
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      payload: { entity: 'quote', entityId: 'quote_1', action: 'CONVERT_TO_ORDER', idempotencyKey: 'idem_failed' },
    });

    expect(res.statusCode).toBe(422);
    expect(prisma.cpqTransitionLedger.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        tenantId: 'ten_test', entity: 'quote', entityId: 'quote_1', action: 'CONVERT_TO_ORDER',
        idempotencyKey: 'idem_failed', status: 'FAILED', error: expect.objectContaining({ message: expect.stringMatching(/accepted/) }),
      }),
    }));
    expect(prisma.quote.update).not.toHaveBeenCalled();
    expect(prisma.outboxMessage.create).not.toHaveBeenCalled();
  });

  it('rejects stale quote to order transitions', async () => {
    prisma = createMockPrisma({
      quoteRevision: {
        findFirst: vi.fn(async () => ({ id: 'rev_2', quoteId: 'quote_1', version: 2, status: 'ACCEPTED' })),
      },
    });
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      headers: { 'x-correlation-id': 'corr_2' },
      payload: { entity: 'quote', entityId: 'quote_1', action: 'CONVERT_TO_ORDER', idempotencyKey: 'idem_2' },
    });

    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.payload).error.code).toBe('BUSINESS_RULE');
  });

  it('sends an approved quote through the transition contract', async () => {
    prisma = createMockPrisma({
      quote: {
        count: vi.fn(async () => 0),
        findFirst: vi.fn(async () => makeQuote({ status: 'APPROVED', approvalStatus: 'APPROVED' })),
        update: vi.fn(async ({ where, data }) => makeQuote({ id: where.id, status: 'SENT', ...data })),
        create: vi.fn(),
      },
      quoteRevision: {
        create: vi.fn(async ({ data }) => ({ id: 'rev_2', ...data })),
        findFirst: vi.fn(async () => ({ id: 'rev_1', quoteId: 'quote_1', version: 1, status: 'APPROVED' })),
      },
    });
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      headers: { 'x-correlation-id': 'corr_send' },
      payload: { entity: 'quote', entityId: 'quote_1', action: 'SEND_TO_CUSTOMER', idempotencyKey: 'send_1' },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data).toEqual(expect.objectContaining({
      previousStatus: 'APPROVED',
      nextStatus: 'SENT',
      correlationId: 'corr_send',
    }));
  });

  it('submits a DRQ transition for approval through finance authority', async () => {
    const app = createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/cpq/transitions',
      headers: { 'x-correlation-id': 'corr_drq' },
      payload: {
        entity: 'drq',
        entityId: 'drq_1',
        action: 'SUBMIT_FOR_APPROVAL',
        idempotencyKey: 'drq_submit_1',
        payload: {
          quoteRevisionId: 'rev_1',
          approvalRequestId: 'approval_drq_1',
        },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).data).toEqual(expect.objectContaining({
      previousStatus: 'DRAFT',
      nextStatus: 'PENDING',
      correlationId: 'corr_drq',
      transitionLedgerId: 'ledger_1',
    }));
    expect(prisma.discountRequest.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PENDING', approvalRequestId: 'approval_drq_1' }),
    }));
    expect(prisma.outboxMessage.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        aggregateType: 'discount_request',
        aggregateId: 'drq_1',
        eventType: 'drq.requested',
      }),
    }));
  });
});

describe('Seller handoff', () => {
  it.each([
    ['APPROVED', false, ['SEND_TO_CUSTOMER']],
    ['SENT', false, ['REQUEST_SIGNATURE']],
    ['VIEWED', false, ['REQUEST_SIGNATURE']],
    ['ACCEPTED', false, ['CONVERT_TO_ORDER']],
    ['ACCEPTED', true, []],
  ] as const)('uses current transition rules for %s with pending signature %s', async (status, pending, expected) => {
    const quote = makeQuote({ status, expiresAt: new Date(Date.now() + 86400000) });
    const db = createMockPrisma({
      quote: { findFirst: () => quote, findFirstOrThrow: () => quote },
      quoteRevision: { findFirst: () => ({ version: quote.version, status }) },
      salesOrder: { findFirst: () => null },
      quoteESignEnvelope: { findFirst: () => pending ? { id: 'pending' } : null },
    });
    const app = createTestApp(db);
    await registerQuoteDocumentRoutes(app, db as never, makeProducer() as never);
    const res = await app.inject({ method: 'GET', url: '/api/v1/quotes/quote_1/actions' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data?.allowed).toEqual(expected);
    await app.close();
  });

  it('applies seller coverage to RFQ reads, edits, review and alternate CPQ commands', async () => {
    const findFirst = vi.fn(async () => null);
    const findMany = vi.fn(async () => []);
    const db = createMockPrisma({ rFQ: { findFirst, findMany } });
    const app = createTestApp(db, ['quotes:read', 'quotes:update', 'quotes:send', 'quotes:create', 'deals:read:own']);
    await registerRFQRoutes(app, db as never, makeProducer() as never);
    const id = 'c' + 'a'.repeat(24);
    const base = '/api/v1/rfqs/' + id;
    const list = await app.inject({ method: 'GET', url: '/api/v1/rfqs' });
    expect(list.statusCode, list.body).toBe(200);
    const where = { tenantId: 'ten_test', deletedAt: null, ownerId: { in: ['usr_test'] } };
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining(where) }));
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const res = await app.inject({ method, url: base, ...(method === 'PATCH' && { payload: { title: 'New' } }) });
      expect(res.statusCode, res.body).toBe(404);
    }
    for (const action of ['send','review','return','respond','ready','cancel','convert']) {
      const res = await app.inject({ method: 'POST', url: base + '/' + action, payload: { reason: 'Review' } });
      expect(res.statusCode, res.body).toBe(404);
    }
    const res = await app.inject({ method: 'POST', url: '/api/v1/cpq/transitions',
      payload: { entity: 'rfq', entityId: id, action: 'START_REVIEW', idempotencyKey: 'one' } });
    expect(res.statusCode, res.body).toBe(404);
    expect(findFirst).toHaveBeenCalledTimes(11);
    expect(findFirst).toHaveBeenCalledWith({ where: { ...where, id }, select: { id: true } });
    await app.close();
  });

  it('allows an RFQ manager handoff only to an in-tenant report and distinguishes directory outages', async () => {
    const base = createMockPrisma();
    const id = 'c' + 'a'.repeat(24);
    const row = { ...await base.rFQ.findFirst(), id, ownerId: 'seller', status: 'SENT' };
    const db = createMockPrisma({
      rFQ: {
        findFirst: async ({ where }: any) => where.id === id && where.tenantId === row.tenantId &&
          (!where.ownerId || where.ownerId.in.includes(row.ownerId)) ? row : null,
        findMany: async ({ where }: any) => where.ownerId.in.includes(row.ownerId) ? [row] : [],
        updateMany: base.rFQ.updateMany, update: base.rFQ.update,
      },
      cpqTransitionLedger: { ...base.cpqTransitionLedger, findMany: async () => [] },
    });
    const app = createTestApp(db, ROLE_PERMISSIONS.SALES_MANAGER);
    await registerRFQRoutes(app, db as never, makeProducer() as never);
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture-only');
    let data = [{ userId: 'seller', tenantId: 'other' }];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data })));
    const detail = '/api/v1/rfqs/' + id;
    const review = () => app.inject({ method: 'POST', url: detail + '/review' });
    try {
      expect((await app.inject({ url: detail })).statusCode).toBe(404);
      expect((await review()).statusCode).toBe(404);
      expect((await app.inject({ url: '/api/v1/rfqs' })).json()).toMatchObject({ team: 'empty', data: [] });
      data = [{ userId: 'seller', tenantId: 'ten_test' }];
      expect((await app.inject({ url: detail })).statusCode).toBe(200);
      const result = await review();
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().data.status).toBe('REVIEWING');
      vi.stubEnv('INTERNAL_SERVICE_TOKEN', '');
      expect((await app.inject({ url: '/api/v1/rfqs' })).json()).toMatchObject({ team: 'unavailable', data: [] });
      expect((await app.inject({ url: detail })).statusCode).toBe(503);
      expect((await review()).statusCode).toBe(503);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await app.close();
    }
  });

  it('does not let quote update substitute for RFQ submission permission', async () => {
    const prisma = createMockPrisma();
    const app = createTestApp(prisma, ['quotes:update']);
    const res = await app.inject({ method: 'POST', url: '/api/v1/cpq/transitions',
      payload: { entity: 'rfq', entityId: 'rfq_1', action: 'SUBMIT_FOR_REVIEW', idempotencyKey: 'one' } });
    expect(res.statusCode).toBe(403);
    expect(prisma.rFQ.findFirst).not.toHaveBeenCalled();
    await app.close();
  });

  it('returns the RFQ with the reason, allows revision and converts the response', async () => {
    const base = createMockPrisma();
    const id = 'c' + 'a'.repeat(24);
    const row = { ...await base.rFQ.findFirst(), status: 'DRAFT', id };
    const db = createMockPrisma({ rFQ: {
      updateMany: base.rFQ.updateMany,
      findFirst: async () => ({ ...row }),
      update: async ({ data }: any) => {
        for (const [key, value] of Object.entries(data)) if (value !== undefined) Object.assign(row, { [key]: value });
        return { ...row };
      },
    } });
    const app = createTestApp(db);
    await registerRFQRoutes(app, db as never, makeProducer() as never);
    const post = async (action: string, payload: Record<string,string> = {}) => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/rfqs/' + id + '/' + action, payload });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data;
    };
    await post('send');
    await post('review');
    expect((await post('return', { reason: 'Need SKU confirmation' })).internalNotes).toContain('Need SKU confirmation');
    const revise = await app.inject({ method: 'PATCH', url: '/api/v1/rfqs/' + id, payload: { title: 'Confirmed SKU' } });
    expect(revise.statusCode).toBe(200);
    await post('send');
    await post('review');
    expect((await post('respond', { summary: 'Vendor approved' })).vendorResponses[0].summary).toBe('Vendor approved');
    expect((await post('convert')).quoteId).toBe('quote_created');
    expect(db.quote.create).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
