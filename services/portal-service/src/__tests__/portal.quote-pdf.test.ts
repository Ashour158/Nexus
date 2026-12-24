import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createService, globalErrorHandler } from '@nexus/service-utils';
import { createPortalService } from '../services/portal.service.js';
import { registerPortalRoutes } from '../routes/portal.routes.js';

/**
 * The public quote download, driven through the route a customer's browser hits.
 *
 * A portal caller has no user JWT. The fetch stub mirrors the two services' real
 * surfaces: finance's user quote route answers a mesh bearer with 401 (that is what it
 * does), and the document service answers a mesh bearer on its user route the same way,
 * while its internal route wants x-service-token plus x-tenant-id. So the unpatched
 * portal - which posts the mesh token as a bearer to the user route - gets the 401 and
 * turns it into a failed download, which is the production symptom.
 */

vi.mock('../lib/pinned-lookup.js', () => ({
  findPortalTokenByToken: vi.fn(async () => ({
    id: 'pt_1',
    tenantId: 'tenant_1',
    token: 'tok-live',
    entityType: 'QUOTE', quoteVersion: 2, quoteStatus: 'SENT',
    entityId: 'quote_1',
    createdBy: 'usr_1',
    expiresAt: new Date(Date.now() + 86_400_000),
  })),
}));

const MESH_TOKEN = 'mesh-token-current';
const PDF_BYTES = Buffer.from('%PDF-1.4 fake');

const calls: Array<{ url: string; headers: Record<string, string> }> = [];

let quoteStatus = 'SENT';
const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  calls.push({ url: target, headers });

  // The context read the download route does first.
  if (target.endsWith('/api/v1/internal/quotes/quote_1')) {
    if (headers['x-service-token'] !== MESH_TOKEN) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    return new Response(
      JSON.stringify({ success: true, data: { id: 'quote_1', version: 2, quoteNumber: 'Q-1', status: quoteStatus } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }

  const isInternalDocRoute = target.includes('/api/v1/internal/quotes/quote_1?pdfVersion=1');
  if (isInternalDocRoute) {
    if (headers['x-service-token'] !== MESH_TOKEN) {
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    if (!headers['x-tenant-id']) {
      return new Response(JSON.stringify({ success: false }), { status: 400 });
    }
    return new Response(PDF_BYTES, {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });
  }
  // Every user-JWT route refuses a mesh bearer, as the real ones do.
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
  vi.stubEnv('DOCUMENT_SERVICE_URL', 'http://document-service.test');
  vi.stubEnv('FINANCE_SERVICE_URL', 'http://finance-service.test');
  vi.stubGlobal('fetch', fetchStub);

  app = await createService({
    name: 'portal-service',
    port: 3015,
    jwtSecret: '12345678901234567890123456789012',
    corsOrigins: ['http://localhost:3000'],
    // Same as the service's own bootstrap: the token routes carry no JWT.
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

describe('GET /portal/:token/download for a live quote link', () => {
  it('returns the PDF the customer was sent', async () => {
    calls.length = 0;

    const res = await app.inject({ method: 'GET', url: '/portal/tok-live/download' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');

    const docCall = calls.find((c) => c.url.includes('/quotes/quote_1?pdfVersion=1'));
    expect(docCall).toBeDefined();
    expect(docCall?.url).toBe('http://finance-service.test/api/v1/internal/quotes/quote_1?pdfVersion=1');
    expect(docCall?.headers['x-service-token']).toBe(MESH_TOKEN);
    expect(docCall?.headers['x-tenant-id']).toBe('tenant_1');
  });

  it.each(['ACCEPTED', 'CONVERTED'])('downloads the original package after %s only for the accepting token', async status => {
    quoteStatus = status;
    try {
      const route = '/portal/tok-live/download';
      expect((await app.inject(route)).statusCode).toBe(404);
      prisma.portalAuditLog.findFirst.mockResolvedValue({ action: 'accepted' });
      const response = await app.inject(route);
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(PDF_BYTES);
    } finally {
      quoteStatus = 'SENT';
      prisma.portalAuditLog.findFirst.mockResolvedValue(null);
    }
  });

  it.each([200, 502])('treats non-PDF response with upstream status %s as a gateway failure', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) =>
        String(url).endsWith('/api/v1/internal/quotes/quote_1')
          ? new Response(JSON.stringify({ success: true, data: { id: 'quote_1', version: 2, status: 'SENT' } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          : new Response(JSON.stringify({ success: false }), { status })
      )
    );

    const res = await app.inject({ method: 'GET', url: '/portal/tok-live/download' });

    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('BAD_GATEWAY');
    vi.stubGlobal('fetch', fetchStub);
  });
});
