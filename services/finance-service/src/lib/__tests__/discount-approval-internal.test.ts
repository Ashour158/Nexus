import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { NexusError } from '@nexus/service-utils';
import { checkDiscountApproval } from '../discount-approval.js';

/**
 * Drives the real discount-approval call path against a stand-in approval
 * service that enforces the same rule production does:
 *
 *   - a path outside `/api/v1/internal/` requires an end-user JWT, so a mesh
 *     token sent as `Authorization: Bearer` is answered 401 (this is the global
 *     preHandler in @nexus/service-utils, reproduced here);
 *   - `/api/v1/internal/approval/requests` requires `x-service-token`.
 *
 * Before this change the caller sent the Bearer, took the 401 as "no approval
 * exists", opened nothing, and returned `required: true` with no request id — so
 * a discounted quote waited for an approver who was never told. The first test
 * below is the one that fails against that code: it asserts a request exists in
 * the approval service afterwards, not merely that a call returned 200.
 */

const SERVICE_TOKEN = 'mesh-secret-for-tests';
const TENANT = 'tenant-alpha';

interface ApprovalRow {
  id: string;
  tenantId: string;
  module: string;
  recordId: string;
  requestedBy: string;
  status: string;
  data: Record<string, unknown>;
}

interface SeenCall {
  method: string;
  url: string;
  headers: Record<string, unknown>;
  body?: Record<string, unknown>;
}

let app: FastifyInstance;
let baseUrl: string;
let rows: ApprovalRow[];
let seen: SeenCall[];
let internalBehaviour: 'ok' | 'reject';

function buildStub() {
  const stub = Fastify({ logger: false });

  // Record every call first (the body is only parsed by preHandler time), then
  // apply the rule the real service applies: anything not under
  // /api/v1/internal/ needs a real end-user JWT, and a mesh token is not one.
  stub.addHook('preHandler', async (request) => {
    seen.push({
      method: request.method,
      url: request.url,
      headers: request.headers as Record<string, unknown>,
      body: (request.body ?? undefined) as Record<string, unknown> | undefined,
    });
  });

  stub.addHook('preHandler', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (path.startsWith('/api/v1/internal/')) return;
    return reply.code(401).send({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token', requestId: request.id },
    });
  });

  stub.post('/api/v1/internal/approval/requests', async (request, reply) => {
    if (internalBehaviour === 'reject' || request.headers['x-service-token'] !== SERVICE_TOKEN) {
      return reply.code(401).send({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Valid x-service-token required', requestId: request.id },
      });
    }
    const body = request.body as {
      module: string;
      recordId: string;
      requestedBy: string;
      data?: Record<string, unknown>;
    };
    const row: ApprovalRow = {
      id: `req_${rows.length + 1}`,
      tenantId: String(request.headers['x-tenant-id']),
      module: body.module,
      recordId: body.recordId,
      requestedBy: body.requestedBy,
      status: 'PENDING',
      data: body.data ?? {},
    };
    rows.push(row);
    return reply.code(201).send({ success: true, data: row });
  });

  stub.get('/api/v1/internal/approval/requests', async (request, reply) => {
    if (request.headers['x-service-token'] !== SERVICE_TOKEN) {
      return reply.code(401).send({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Valid x-service-token required', requestId: request.id },
      });
    }
    const q = request.query as { module?: string; recordId?: string };
    const tenantId = String(request.headers['x-tenant-id']);
    const data = rows.filter(
      (r) =>
        r.tenantId === tenantId &&
        (!q.module || r.module === q.module) &&
        (!q.recordId || r.recordId === q.recordId)
    );
    return reply.send({ success: true, data: { data, total: data.length, page: 1, limit: 100 } });
  });

  return stub;
}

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
  rows = [];
  seen = [];
  internalBehaviour = 'ok';
  process.env.APPROVAL_SERVICE_URL = baseUrl;
  process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
  delete process.env.DISCOUNT_TIER_AUTO_MAX;
  delete process.env.DISCOUNT_APPROVAL_THRESHOLD;
});

afterEach(() => {
  delete process.env.APPROVAL_SERVICE_URL;
  delete process.env.INTERNAL_SERVICE_TOKEN;
});

const subtotal = 10_000;
const discountAmount = 3_200; // 32% — above the 15% auto ceiling

describe('discount approval routing', () => {
  it('opens an approval request an approver can act on', async () => {
    const result = await checkDiscountApproval(
      {} as never,
      TENANT,
      'quote_1',
      subtotal,
      discountAmount,
      'user-rep',
      'Q-1001'
    );

    expect(result.required).toBe(true);
    expect(result.requestId).toBe('req_1');

    // The user-visible assertion: approval-service holds a pending request for
    // this quote, raised by the rep, carrying the amount and the reason.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: TENANT,
      module: 'quote',
      recordId: 'quote_1',
      requestedBy: 'user-rep',
      status: 'PENDING',
    });
    expect(rows[0].data).toMatchObject({
      quoteId: 'quote_1',
      discountPercent: 32,
      reason: 'DISCOUNT_THRESHOLD',
      approverTier: 'DIRECTOR',
    });

    // Transport: the internal route with the service token, and never a Bearer.
    const post = seen.find((c) => c.method === 'POST');
    expect(post?.url).toBe('/api/v1/internal/approval/requests');
    expect(post?.headers['x-service-token']).toBe(SERVICE_TOKEN);
    expect(post?.headers['x-tenant-id']).toBe(TENANT);
    expect(post?.headers.authorization).toBeUndefined();
  });

  it('finds the pending request on a second check instead of opening another', async () => {
    await checkDiscountApproval({} as never, TENANT, 'quote_1', subtotal, discountAmount, 'user-rep', 'Q-1001');
    const second = await checkDiscountApproval(
      {} as never,
      TENANT,
      'quote_1',
      subtotal,
      discountAmount,
      'user-rep',
      'Q-1001'
    );

    expect(second.requestId).toBe('req_1');
    expect(rows).toHaveLength(1);
    expect(seen.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('does not open a request for a discount inside the auto band', async () => {
    const result = await checkDiscountApproval(
      {} as never,
      TENANT,
      'quote_2',
      subtotal,
      500, // 5%
      'user-rep',
      'Q-1002'
    );

    expect(result.required).toBe(false);
    expect(rows).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it('fails loudly when the approval service rejects the call', async () => {
    internalBehaviour = 'reject';

    const failure = checkDiscountApproval(
      {} as never,
      TENANT,
      'quote_3',
      subtotal,
      discountAmount,
      'user-rep',
      'Q-1003'
    );

    await expect(failure).rejects.toBeInstanceOf(NexusError);
    await expect(failure).rejects.toMatchObject({ code: 'APPROVAL_ROUTING_UNAVAILABLE', statusCode: 502 });
    expect(rows).toHaveLength(0);
  });

  it('fails loudly when the mesh token is not configured', async () => {
    delete process.env.INTERNAL_SERVICE_TOKEN;

    const failure = checkDiscountApproval(
      {} as never,
      TENANT,
      'quote_4',
      subtotal,
      discountAmount,
      'user-rep',
      'Q-1004'
    );

    await expect(failure).rejects.toBeInstanceOf(NexusError);
    await expect(failure).rejects.toMatchObject({ code: 'APPROVAL_ROUTING_UNAVAILABLE' });
    // The token check happens before any request leaves the process.
    expect(seen).toHaveLength(0);
  });

  it('never sends a Bearer credential to the approval service', async () => {
    await checkDiscountApproval({} as never, TENANT, 'quote_5', subtotal, discountAmount, 'user-rep', 'Q-1005');

    for (const call of seen) {
      expect(call.headers.authorization).toBeUndefined();
      expect(call.url.startsWith('/api/v1/internal/')).toBe(true);
    }
  });
});
