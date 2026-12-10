import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { NexusError } from '@nexus/service-utils';
import type { CpqPricingResultEx } from '../../cpq/pricing-engine.js';
import { createQuotesService } from '../quotes.service.js';

/**
 * Quote creation opens the approval request that the discount gate will later
 * look for. It used to do that with the mesh token as a Bearer, was answered 401,
 * and `.catch()`ed it — so the quote existed in PENDING_APPROVAL and no approver
 * was ever told.
 *
 * Two things are asserted here, both about what the seller ends up holding:
 *   - on success, exactly one quote and one approval request;
 *   - on failure, no quote at all. A half-made quote is worse than a failed call:
 *     the rep retries, gets a second quote number for the same job, and cannot
 *     tell which one is real. The row is deleted before the error is raised, and
 *     approvalStatus FAILED is only the fallback when that delete itself fails.
 */

const SERVICE_TOKEN = 'mesh-secret-for-tests';
const TENANT = 'tenant-alpha';

let app: FastifyInstance;
let baseUrl: string;
let approvalRows: Array<Record<string, unknown>>;
let rejectApproval: boolean;

function buildStub() {
  const stub = Fastify({ logger: false });
  stub.addHook('preHandler', async (request, reply) => {
    if (request.url.split('?')[0].startsWith('/api/v1/internal/')) return;
    return reply.code(401).send({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token', requestId: request.id },
    });
  });
  stub.post('/api/v1/internal/approval/requests', async (request, reply) => {
    if (rejectApproval || request.headers['x-service-token'] !== SERVICE_TOKEN) {
      return reply.code(500).send({ success: false, error: { code: 'BOOM' } });
    }
    const body = request.body as Record<string, unknown>;
    approvalRows.push(body);
    return reply.code(201).send({ success: true, data: { id: `req_${approvalRows.length}` } });
  });
  return stub;
}

function makePrisma() {
  const quotes: Array<Record<string, unknown>> = [];
  let seq = 0;

  const prisma: Record<string, any> = {
    $transaction: vi.fn(async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
    quoteNumberConfig: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({ tenantId: TENANT, nextSequence: 1, lastYear: 2026, resetYearly: false })),
      update: vi.fn(async () => ({})),
    },
    quoteApprovalTier: { findMany: vi.fn(async () => []) },
    quoteTemplate: { findFirst: vi.fn(async () => null) },
    quoteLine: { deleteMany: vi.fn(async () => ({})), createMany: vi.fn(async () => ({ count: 0 })) },
    quoteRevision: { createMany: vi.fn(async () => ({ count: 1 })) },
    quote: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `quote_${++seq}`, version: 1, ...data };
        quotes.push(row);
        return row;
      }),
      delete: vi.fn(async ({ where }: any) => {
        const index = quotes.findIndex((q) => q.id === where.id);
        if (index >= 0) quotes.splice(index, 1);
        return { id: where.id };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = quotes.find((q) => q.id === where.id);
        if (!row) throw new Error('quote not found');
        Object.assign(row, data);
        return row;
      }),
    },
  };

  return { prisma: prisma as any, quotes };
}

const pricing: CpqPricingResultEx = {
  items: [
    {
      productId: 'prod_1',
      productName: 'Widget',
      sku: 'W-1',
      quantity: 2,
      listPrice: 1000,
      unitPrice: 700,
      discountPercent: 30,
      discountAmount: 300,
      total: 1400,
      taxPercent: 0,
      taxAmount: 0,
      billingType: 'ONE_TIME',
    },
  ],
  subtotal: 2000,
  discountTotal: 600,
  taxTotal: 0,
  total: 1400,
  appliedRules: [],
  floorPriceWarnings: [],
  // Pricing flagged it: this is what makes the create path open an approval.
  approvalRequired: true,
  approvalReasons: ['DISCOUNT_THRESHOLD'],
};

const quoteInput = {
  dealId: 'deal_1',
  accountId: 'acct_1',
  ownerId: 'user-rep',
  name: 'Widgets',
  currency: 'USD',
  appliedPromos: [],
  customFields: {},
} as never;

beforeAll(async () => {
  app = buildStub();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('stub did not bind a port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  approvalRows = [];
  rejectApproval = false;
  process.env.APPROVAL_SERVICE_URL = baseUrl;
  process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
});

afterEach(() => {
  delete process.env.APPROVAL_SERVICE_URL;
  delete process.env.INTERNAL_SERVICE_TOKEN;
});

describe('createQuote approval routing', () => {
  it('keeps the quote and opens exactly one approval request', async () => {
    const { prisma, quotes } = makePrisma();
    const service = createQuotesService(prisma, {} as never);

    const created = await service.createQuote(TENANT, quoteInput, pricing);

    expect(quotes).toHaveLength(1);
    expect(approvalRows).toHaveLength(1);
    expect(approvalRows[0]).toMatchObject({
      module: 'quote',
      recordId: created.id,
      requestedBy: 'user-rep',
    });
    expect(prisma.quote.delete).not.toHaveBeenCalled();
  });

  it('removes the quote when the approval cannot be routed', async () => {
    rejectApproval = true;
    const { prisma, quotes } = makePrisma();
    const service = createQuotesService(prisma, {} as never);

    const attempt = service.createQuote(TENANT, quoteInput, pricing);

    await expect(attempt).rejects.toBeInstanceOf(NexusError);
    await expect(attempt).rejects.toMatchObject({ code: 'APPROVAL_ROUTING_UNAVAILABLE', statusCode: 502 });

    // The row is gone, so a retry produces one quote with one number, and no
    // line items or revision were written for a quote that does not exist.
    expect(quotes).toHaveLength(0);
    expect(prisma.quote.delete).toHaveBeenCalledTimes(1);
    expect(prisma.quoteRevision.createMany).not.toHaveBeenCalled();
  });

  it('leaves a visible FAILED quote when the compensating delete itself fails', async () => {
    rejectApproval = true;
    const { prisma, quotes } = makePrisma();
    prisma.quote.delete.mockRejectedValueOnce(new Error('fk constraint'));
    const service = createQuotesService(prisma, {} as never);

    await expect(service.createQuote(TENANT, quoteInput, pricing)).rejects.toBeInstanceOf(NexusError);

    // Stuck, but honest: the quote is still there and says FAILED.
    expect(quotes).toHaveLength(1);
    expect(quotes[0].approvalStatus).toBe('FAILED');
  });

  it('does not call the approval service when pricing did not require it', async () => {
    const { prisma, quotes } = makePrisma();
    const service = createQuotesService(prisma, {} as never);

    await service.createQuote(TENANT, quoteInput, { ...pricing, approvalRequired: false });

    expect(quotes).toHaveLength(1);
    expect(approvalRows).toHaveLength(0);
  });
});
