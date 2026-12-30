import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import { Prisma } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { BusinessRuleError, ConflictError } from '@nexus/service-utils';
import { createQuotesService } from '../quotes.service.js';

const TENANT = 'tenant_1';
const pricedLine = {
  productId: 'p1', productName: 'Widget', quantity: 1, listPrice: 100, unitPrice: 100,
  discountPercent: 0, discountAmount: 0, taxPercent: 0, taxAmount: 0, total: 100,
};

const evidence = { documentId: 'doc_1', quoteVersion: 0, amount: '1000.00', currency: 'USD', contactId: 'buyer',
  checksum: '43cc23fa52b87b4cc1d02b5b114154151d6adddb17c9fddc06b027fa99e24008' };

function makeQuote(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'q1',
    tenantId: TENANT,
    contactId: 'buyer', customFields: { deliveryPackage: evidence },
    dealId: 'd1',
    accountId: 'a1',
    ownerId: 'u1',
    quoteNumber: 'QUO-2026-00001',
    name: 'Quote 1',
    status: 'DRAFT',
    version: 1,
    currency: 'USD',
    subtotal: new Prisma.Decimal(1000),
    discountAmount: new Prisma.Decimal(0),
    taxAmount: new Prisma.Decimal(0),
    total: new Prisma.Decimal(1000),
    lineItems: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makePrisma() {
  const prisma = {
    quote: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (typeof where.id !== 'string') return null;
        if (where.id === 'sent') return makeQuote({ id: 'sent', status: 'SENT' });
        if (where.id === 'accepted') return makeQuote({ id: 'accepted', status: 'ACCEPTED' });
        if (where.id === 'expired') return null;
        return makeQuote({ id: where.id, status: 'DRAFT' });
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
        makeQuote({ id: where.id, ...data })
      ),
      count: vi.fn(async () => 3),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) =>
        makeQuote({ id: 'q_copy', ...data })
      ),
      updateMany: vi.fn(async () => ({ count: 2 })),
    },
    serviceEstimate: { findFirst: vi.fn(async () => null) },
    paymentSchedule: { findFirst: vi.fn(async () => null) },
    quoteApprovalTier: { findMany: vi.fn(async () => []) },
    approvalMatrixRule: { findMany: vi.fn(async () => []) },
    quoteDocument: { findFirst: vi.fn(async () => ({
      id: 'doc_1', renderData: evidence, checksum: evidence.checksum, contentBase64: Buffer.from('document').toString('base64'),
    })) },
    quoteLine: { deleteMany: vi.fn(), createMany: vi.fn() },
    quoteRevision: { create: vi.fn(), createMany: vi.fn() },
    quoteESignEnvelope: { findFirst: vi.fn(async () => null) },
    quoteNumberConfig: {
      upsert: vi.fn(async () => ({
        tenantId: TENANT,
        prefix: 'QUO',
        separator: '-',
        includeYear: true,
        padding: 5,
        nextSequence: 1,
        resetYearly: true,
        lastYear: new Date().getUTCFullYear(),
      })),
      create: vi.fn(),
      update: vi.fn(),
    },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(async () => []),
  };
  prisma.$transaction.mockImplementation(async (fn: unknown) =>
    (fn as (tx: typeof prisma) => Promise<unknown>)(prisma)
  );
  return prisma;
}

function makeProducer() {
  return { publish: vi.fn(async () => undefined) };
}

it('cannot publish an unversioned quote when the revision write fails', async () => {
  const prisma = makePrisma();
  const tx = makePrisma();
  prisma.$transaction.mockImplementation(async fn => fn(tx));
  tx.quoteRevision.createMany.mockRejectedValueOnce(new Error('revision conflict'));
  const service = createQuotesService(prisma as never, makeProducer() as never);
  await expect(service.sendQuote(TENANT, 'q1', 1)).rejects.toThrow('revision conflict');
  expect(prisma.quote.update).not.toHaveBeenCalled();
  expect(tx.quote.update).toHaveBeenCalledTimes(1);
  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  await expect(service.sendQuote(TENANT, 'q1', 2)).rejects.toBeInstanceOf(ConflictError);
  expect(tx.quote.update).toHaveBeenCalledTimes(1);
});

describe('sendQuote', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let producer: ReturnType<typeof makeProducer>;
  let svc: ReturnType<typeof createQuotesService>;

  beforeEach(() => {
    prisma = makePrisma();
    producer = makeProducer();
    svc = createQuotesService(prisma as never, producer as never);
  });

  it('throws BusinessRuleError when status is not DRAFT', async () => {
    prisma.quote.findFirst = vi.fn(async (_args: unknown) => makeQuote({ status: 'ACCEPTED' })) as never;
    await expect(svc.sendQuote(TENANT, 'q1')).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('sets sentAt to now, changes status to SENT', async () => {
    const res = await svc.sendQuote(TENANT, 'q1');
    expect((res as { status?: string }).status).toBe('SENT');
    expect((res as { sentAt?: Date }).sentAt).toBeTruthy();
  });

  it('does not publish quote.sent directly because commercial outbox owns business events', async () => {
    await svc.sendQuote(TENANT, 'q1');
    expect(producer.publish).not.toHaveBeenCalled();
  });
});

it('guards the viewed transition so opening an older link cannot undo a response', async () => {
  const prisma = makePrisma();
  const service = createQuotesService(prisma as never, makeProducer() as never);
  await service.markQuoteViewed(TENANT, 'sent');
  expect(prisma.quote.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'sent', tenantId: TENANT, version: 1, status: 'SENT' },
  }));
});

describe('acceptQuote', () => {
  let svc: ReturnType<typeof createQuotesService>;

  beforeEach(() => {
    svc = createQuotesService(makePrisma() as never, makeProducer() as never);
  });

  it('throws BusinessRuleError when status is not SENT', async () => {
    await expect(svc.acceptQuote(TENANT, 'q1')).rejects.toBeInstanceOf(BusinessRuleError);
  });

  it('rejects stale portal decisions and guards the final write against a concurrent response', async () => {
    const prisma = makePrisma();
    const service = createQuotesService(prisma as never, makeProducer() as never);
    await expect(service.acceptQuote(TENANT, 'sent', 2)).rejects.toBeInstanceOf(ConflictError);
    await expect(service.rejectQuote(TENANT, 'sent', 'Declined', 2)).rejects.toBeInstanceOf(ConflictError);
    expect(prisma.quote.update).not.toHaveBeenCalled();
    await service.acceptQuote(TENANT, 'sent', 1);
    expect(prisma.quote.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'sent', tenantId: TENANT, version: 1, status: 'SENT' },
    }));
  });

  it('blocks a second offer before marking the quote sent', async () => {
    const db = makePrisma();
    db.quote.findFirst.mockResolvedValueOnce(makeQuote()).mockResolvedValueOnce(makeQuote({ id: 'won', status: 'ACCEPTED' }));
    const service = createQuotesService(db as never, makeProducer() as never);
    await expect(service.sendQuote(TENANT, 'q1', 1)).rejects.toMatchObject({ statusCode: 409, code: 'DEAL_QUOTE_ACCEPTED' });
    expect(db.quote.update).not.toHaveBeenCalled();
  });

  it('refuses a sibling quote once the same deal has been accepted', async () => {
    const db = makePrisma();
    db.quote.findFirst.mockResolvedValueOnce(makeQuote({ id:'sent',status:'SENT' }))
      .mockResolvedValueOnce(makeQuote({ id:'other',status:'ACCEPTED' }));
    const service = createQuotesService(db as never, makeProducer() as never);
    await expect(service.acceptQuote(TENANT,'sent',1)).rejects.toMatchObject({
      statusCode: 409, code: 'DEAL_QUOTE_ACCEPTED', message: expect.stringContaining('already been accepted'),
    });
    expect(db.$queryRaw).toHaveBeenCalledOnce();
    expect(db.quote.update).not.toHaveBeenCalled();
  });

  it('sets acceptedAt, changes status to ACCEPTED', async () => {
    const svc2 = createQuotesService(
      {
        ...makePrisma(),
        quote: {
          ...makePrisma().quote,
          findFirst: vi.fn(async (_args: unknown) => makeQuote({ id: 'sent', status: 'SENT' })) as never,
        },
      } as never,
      makeProducer() as never
    );
    const res = await svc2.acceptQuote(TENANT, 'sent');
    expect((res as { status?: string }).status).toBe('ACCEPTED');
    expect((res as { acceptedAt?: Date }).acceptedAt).toBeTruthy();
  });
});

describe('duplicateQuote', () => {
  it('prevents copying service estimates and changing the approved buyer', async () => {
    const db = { ...makePrisma(), serviceEstimate: { findFirst: vi.fn(async () => ({ id: 'source' })) } };
    const svc = createQuotesService(db as never, makeProducer() as never);
    await expect(svc.duplicateQuote(TENANT, 'q1')).rejects.toThrow(/cannot be copied/);
    await expect(svc.updateQuote(TENANT, 'q1', { contactId: 'new-contact' })).rejects.toThrow(/verified buyer/);
    expect(db.quote.create).not.toHaveBeenCalled();
  });
  it('creates new DRAFT with status=DRAFT, version=1', async () => {
    const svc = createQuotesService(makePrisma() as never, makeProducer() as never);
    const res = await svc.duplicateQuote(TENANT, 'q1');
    expect((res as { status?: string }).status).toBe('DRAFT');
    expect((res as { version?: number }).version).toBe(1);
  });

  it('appends " (Copy)" to the name', async () => {
    const svc = createQuotesService(makePrisma() as never, makeProducer() as never);
    const res = await svc.duplicateQuote(TENANT, 'q1');
    expect((res as { name?: string }).name).toContain(' (Copy)');
  });

  it('copies all line items', async () => {
    const prisma = makePrisma();
    const lineItems = [pricedLine, { ...pricedLine, productId: 'p2' }];
    prisma.quote.findFirst = vi.fn(async (_args: unknown) => makeQuote({ lineItems })) as never;
    const svc = createQuotesService(prisma as never, makeProducer() as never);
    const res = await svc.duplicateQuote(TENANT, 'q1');
    expect((res as { lineItems?: unknown[] }).lineItems).toEqual(lineItems);
    expect(prisma.quoteLine.createMany).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ productId: 'p1', quoteId: 'q_copy', sortOrder: 0 }),
      expect.objectContaining({ productId: 'p2', quoteId: 'q_copy', sortOrder: 1 }),
    ] });
  });
});

describe('expireQuotes', () => {
  it('is disabled so batch expiry cannot bypass CPQ transition authority', async () => {
    const prisma = makePrisma();
    const svc = createQuotesService(prisma as never, makeProducer() as never);

    await expect(svc.expireQuotes(TENANT)).rejects.toBeInstanceOf(BusinessRuleError);
    expect(prisma.quote.updateMany).not.toHaveBeenCalled();
  });
});

// ── Approval request on quote create ─────────────────────────────────────────
// The POST used to go to the end-user route with the mesh secret as a Bearer,
// get 401'd, and be swallowed by `.catch(console.error)`: the quote sat
// PENDING_APPROVAL with no request for anyone to approve. Unpatched, the first
// test fails because the request never reaches the internal surface, and the
// second because the quote is left claiming PENDING.
describe('quote create requests approval on the internal surface', () => {
  let server: import('node:http').Server;
  let seen: string[] = [];
  let reply: 'ok' | 'forbidden';
  let baseUrl: string;

  const pricing = {
    items: [pricedLine],
    subtotal: 100,
    discountAmount: 0,
    taxAmount: 0,
    total: 100,
    approvalRequired: true,
    appliedRules: [],
    floorPriceWarnings: [],
    approvalReasons: [],
  } as never;

  const input = {
    accountId: 'acc-1',
    dealId: 'deal-1',
    ownerId: 'user-1',
    currency: 'USD',
    customFields: { approverHierarchy: ['manager'] },
  } as never;

  function makePrismaWithTiers() {
    const prisma = makePrisma() as unknown as Record<string, unknown>;
    prisma.approvalMatrixRule = { findMany: vi.fn(async () => []) };
    prisma.quoteApprovalTier = { findMany: vi.fn(async () => []) };
    return prisma as unknown as ReturnType<typeof makePrisma>;
  }

  beforeEach(async () => {
    seen = [];
    reply = 'ok';
    const http = await import('node:http');
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        seen.push(
          `${req.method} ${req.url} auth=${req.headers.authorization ?? 'none'} svc=${req.headers['x-service-token'] ?? 'none'}`
        );
        res.writeHead(reply === 'ok' ? 201 : 403, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply === 'ok' ? { success: true, data: { id: 'req-9' } } : { success: false }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as import('node:net').AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    process.env.APPROVAL_SERVICE_URL = baseUrl;
    process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
  });

  afterEach(() => {
    server.close();
  });

  it('posts to the internal approval route with the service token, not a Bearer', async () => {
    const prisma = makePrismaWithTiers();
    const svc = createQuotesService(prisma as never, makeProducer() as never);
    await svc.createQuote(TENANT, input, pricing);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('POST /api/v1/internal/approval/requests');
    expect(seen[0]).toContain('auth=none');
    expect(seen[0]).toContain('svc=mesh-secret');
  });

  it('marks the quote REQUEST_FAILED when the approval cannot be created', async () => {
    reply = 'forbidden';
    const prisma = makePrismaWithTiers();
    const svc = createQuotesService(prisma as never, makeProducer() as never);
    const created = await svc.createQuote(TENANT, input, pricing);

    expect((created as { approvalStatus?: string }).approvalStatus).toBe('REQUEST_FAILED');
    expect(prisma.quote.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { approvalStatus: 'REQUEST_FAILED' } })
    );
  });

  it('blocks acceptQuote when approvalRequired is true and approvalStatus is not APPROVED', async () => {
    const prisma = makePrisma();
    prisma.quote.findFirst.mockResolvedValueOnce(
      makeQuote({ id: 'q_unapproved', status: 'SENT', approvalRequired: true, approvalStatus: 'PENDING' })
    );
    const svc = createQuotesService(prisma as never, makeProducer() as never);

    await expect(svc.acceptQuote(TENANT, 'q_unapproved')).rejects.toThrow(BusinessRuleError);
    expect(prisma.quote.update).not.toHaveBeenCalled();
  });
});

