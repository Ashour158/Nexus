import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createService, globalErrorHandler } from '@nexus/service-utils';
import { findPortalTokenByToken } from '../lib/pinned-lookup.js';
import { createPortalService } from '../services/portal.service.js';
import { registerPortalRoutes } from '../routes/portal.routes.js';

/**
 * The portal data page, driven through the route a customer's browser hits.
 *
 * A portal caller has no user JWT. The fetch stub mirrors the real surfaces: a mesh
 * bearer on a user route is a 401, and finance's internal revenue routes take
 * x-service-token plus x-tenant-id at their unprefixed /internal/... path. So the
 * unpatched service gets the 401, turns it into `data: null`, and the page renders with
 * nothing on it and nothing logged - the defect.
 */

vi.mock('../lib/pinned-lookup.js', () => ({
  findPortalTokenByToken: vi.fn(async () => ({
    id: 'pt_1',
    tenantId: 'tenant_1',
    token: 'tok-live',
    entityType: 'QUOTE', quoteVersion: 1, quoteStatus: 'SENT',
    entityId: 'quote_1',
    createdBy: 'usr_1',
    expiresAt: new Date(Date.now() + 86_400_000),
  })),
}));

const MESH_TOKEN = 'mesh-token-current';
const calls: Array<{ url: string; headers: Record<string, string> }> = [];

const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  calls.push({ url: target, headers });

  if (target.endsWith('/api/v1/internal/quotes/quote_1')) {
    if (headers['x-service-token'] !== MESH_TOKEN) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    return new Response(
      JSON.stringify({
        success: true,
        data: { id: 'quote_1', version: 1, quoteNumber: 'Q-1', total: 1000, status: 'SENT', notes: 'Private', accountId: 'a1',
          lineItems: [{ name: 'Service', unitPrice: 1000, unitCost: 500, margin: 500, productId: 'private' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  return new Response(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED' } }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  });
});

const prisma = {
  portalToken: { update: vi.fn().mockResolvedValue({}) },
  portalAuditLog: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}) },
  portalBranding: { findUnique: vi.fn().mockResolvedValue(null) },
};

let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv('AUTH_JWKS_URL', '');
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', MESH_TOKEN);
  vi.stubEnv('FINANCE_SERVICE_URL', 'http://finance-service.test');
  vi.stubEnv('CRM_SERVICE_URL', 'http://crm-service.test');
  vi.stubGlobal('fetch', fetchStub);

  app = await createService({
    name: 'portal-service',
    port: 3015,
    jwtSecret: '12345678901234567890123456789012',
    corsOrigins: ['http://localhost:3000'],
    publicPrefixes: ['/portal/'],
  });
  app.setErrorHandler(globalErrorHandler);
  const portal = createPortalService(prisma as never, prisma as never, null);
  await registerPortalRoutes(app, portal);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GET /portal/:token', () => {
  it('renders the quote the token names, read through finance internal', async () => {
    calls.length = 0;

    const res = await app.inject({ method: 'GET', url: '/portal/tok-live' });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.entityData).toMatchObject({ id: 'quote_1', quoteNumber: 'Q-1', status: 'SENT' });

    expect(res.json().data.entityData).not.toHaveProperty('notes');
    expect(res.json().data.entityData).not.toHaveProperty('accountId');
    expect(res.json().data.entityData.lineItems).toEqual([{ name: 'Service', unitPrice: 1000 }]);
    const read = calls.find((c) => c.url.endsWith('/api/v1/internal/quotes/quote_1'));
    expect(read).toBeDefined();
    expect(read?.url).toBe('http://finance-service.test/api/v1/internal/quotes/quote_1');
    expect(read?.headers['x-service-token']).toBe(MESH_TOKEN);
    expect(read?.headers['x-tenant-id']).toBe('tenant_1');
  });

  it('says the page could not be loaded when the owning service is down, instead of rendering blank', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ success: false }), { status: 500 }))
    );

    const res = await app.inject({ method: 'GET', url: '/portal/tok-live' });

    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('ENTITY_READ_FAILED');
    vi.stubGlobal('fetch', fetchStub);
  });

  it('keeps the expired-link answer for an entity that no longer exists', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ success: false }), { status: 404 }))
    );

    const res = await app.inject({ method: 'GET', url: '/portal/tok-live' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.message).toBe('Portal link expired or invalid');
    vi.stubGlobal('fetch', fetchStub);
  });
});

it('refuses revoked, expired, unbound and out-of-scope portal links before reading finance', async () => {
  const pinned = vi.mocked(findPortalTokenByToken);
  const row = await pinned({} as never, 'tok-live');
  calls.length = 0;
  for (const link of [null, { ...row!, expiresAt: new Date(0) }, { ...row!, quoteVersion: null },
    { ...row!, entityType: 'INVOICE' as const }]) {
    pinned.mockResolvedValueOnce(link);
    expect((await app.inject({ method: 'GET', url: '/portal/tok-live' })).statusCode).toBe(404);
  }
  expect(calls).toHaveLength(0);
});

it('refuses a different revision before marking the quote viewed', async () => {
  const pinned = vi.mocked(findPortalTokenByToken);
  const row = await pinned({} as never, 'tok-live');
  pinned.mockResolvedValueOnce({ ...row!, quoteVersion: 2 });
  calls.length = 0;
  expect((await app.inject({ method: 'GET', url: '/portal/tok-live' })).statusCode).toBe(404);
  expect(calls.some(call => call.url.endsWith('mark-viewed'))).toBe(false);
});


describe('Buyer receipt after finance decision', () => {
  it.each([409, 200])('remembers definitive Finance outcome %i without another signature', async status => {
    const actions: string[] = [];
    let attestation: unknown;
    const db = {
      portalAuditLog: {
        findFirst: async () => actions.length ? { action: actions.at(-1), createdAt: new Date(), attestation } : null,
        create: async ({ data }: { data: { action: string; attestation?: unknown } }) => { attestation = data.attestation; return actions.push(data.action); },
      },
      $queryRaw: async () => [{ id: 'pt_1' }],
      $transaction: async (cb: (client: unknown) => Promise<unknown>) => cb(db),
    };
    const quote = { id: 'quote_1', quoteNumber: 'Q-02', sellerName: 'Green Co', status: 'VIEWED', version: 2, currency: 'USD', total: 9000,
      subtotal: 9000, lineItems: [{ name: 'Service' }] };
    const request = vi.fn(async (_url: string, init: RequestInit) => init.method === 'POST'
      ? Response.json(status === 409 ? { error: { code: 'DEAL_QUOTE_ACCEPTED' } } : { success: true, data: { status: 'ACCEPTED' } }, { status })
      : Response.json({ data: quote }));
    vi.stubGlobal('fetch', request);
    try {
      const service = createPortalService(db as never, db as never);
      if (status === 409) await expect(service.accept('tok-live', {}, 2)).rejects.toThrow();
      else expect((await service.accept('tok-live', {}, 2))?.accepted).toBe(true);
      const decision = status === 409 ? 'superseded' : 'accepted';
      expect(actions).toEqual(['pending_accepted', decision]);
      const ctx = await service.getPortalContext('tok-live');
      expect(ctx).toMatchObject({ entityType: 'RECEIPT', decision });
      if (status === 200) expect(ctx).toMatchObject({ receipt: { quoteNumber: 'Q-02', sellerName: 'Green Co', currency: 'USD', total: 9000 } });
      else expect(ctx).not.toHaveProperty('receipt');
      expect(ctx).not.toHaveProperty('entityData');
      if (status === 409) await expect(service.accept('tok-live', {}, 2)).rejects.toThrow();
      else expect((await service.accept('tok-live', {}, 2))?.accepted).toBe(true);
      expect(request.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
    } finally {
      vi.stubGlobal('fetch', fetchStub);
    }
  });
});
