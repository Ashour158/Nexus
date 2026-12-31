// The production symptom, driven through the real service path.
//
// createDiscountRequest used to POST the end-user route with the mesh secret as
// a Bearer, get 401'd, swallow it, and store the discount request with no
// approval behind it: the rep sees "submitted", no approver ever sees it.
//
// Unpatched failure:
//   expected undefined to be 'req-1'   (approvalRequestId on the stored request)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Prisma } from '../../../../../node_modules/.prisma/finance-client/index.js';
import { createDiscountRequestsService } from '../discount-requests.service.js';

const INTERNAL = '/api/v1/internal/approval/requests';

function fakePrisma(quote: Record<string, unknown>) {
  const stored: Record<string, unknown>[] = [];
  const prisma = {
    quote: {
      findFirst: async () => quote,
      update: async ({ data }: { data: Record<string, unknown> }) => ({ ...quote, ...data }),
    },
    discountRequest: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: 'drq-1', ...data };
        stored.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = stored.find((r) => r.id === where.id) ?? { id: where.id };
        Object.assign(row, data);
        return row;
      },
    },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
  };
  return { prisma: prisma as never, stored };
}

const producer = { publish: async () => undefined } as never;

let server: http.Server;
let seen: string[] = [];

function startServer(): Promise<number> {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} auth=${req.headers.authorization ?? 'none'} svc=${req.headers['x-service-token'] ?? 'none'}`);
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization) return send(401, { success: false });
      if (req.headers['x-service-token'] !== 'mesh-secret') return send(401, { success: false });
      if ((req.url ?? '').split('?')[0] !== INTERNAL) return send(404, { success: false });
      return send(201, { success: true, data: { id: 'req-1', status: 'PENDING' } });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  );
}

const quote = {
  id: 'quote-1',
  tenantId: 'tenant-1',
  status: 'DRAFT',
  subtotal: new Prisma.Decimal('1000.01'),
  lineItems: [{ listPrice: 1000.01, quantity: 1, taxPercent: 0 }],
  discountAmount: new Prisma.Decimal(0),
  quoteNumber: 'Q-1',
  accountId: 'acc-1',
  contactId: null,
  dealId: null,
  currency: 'USD',
  pricingBreakdown: {},
  version: 1,
};

beforeEach(async () => {
  seen = [];
  const port = await startServer();
  process.env.APPROVAL_SERVICE_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_SERVICE_TOKEN = 'mesh-secret';
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  server.close();
  vi.restoreAllMocks();
});

describe('a discount request ends up with an approval someone can act on', () => {
  it('refuses to report submission if no policy can be routed',async()=>{
    const {prisma}=fakePrisma(quote);
    process.env.INTERNAL_SERVICE_TOKEN='test-unavailable';
    await expect(createDiscountRequestsService(prisma,producer).createDiscountRequest('tenant-1',{
      quoteId:'quote-1',requestedDiscountPercent:18,reasonCode:'COMPETITIVE_MATCH',
      winningProbabilityIfApproved:70,customFields:{},
    } as never,'rep')).rejects.toThrow('active discount policy');
  });
  it('stores the approval request id on the discount request', async () => {
    const { prisma } = fakePrisma(quote);
    const service = createDiscountRequestsService(prisma, producer);

    const created = await service.createDiscountRequest(
      'tenant-1',
      {
        quoteId: 'quote-1',
        requestedDiscountPercent: 30,
        reasonCode: 'COMPETITIVE_MATCH',
        winningProbabilityIfApproved: 70,
        customFields: {},
      } as never,
      'user-1'
    );

    expect((created as { approvalRequestId?: string }).approvalRequestId).toBe('req-1');
    expect(created.requestedDiscountAmount.toString()).toBe('300');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('POST /api/v1/internal/approval/requests');
    expect(seen[0]).toContain('auth=none');
    expect(seen[0]).toContain('svc=mesh-secret');
  });
});
