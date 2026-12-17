import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';

vi.mock('../services/pdf.service.js', () => ({
  htmlToPdf: vi.fn(async () => Buffer.from('%PDF-1.4 rendered')),
}));

import { htmlToPdf } from '../services/pdf.service.js';
import { registerInternalDocumentRoutes } from './internal.routes.js';

const MESH_TOKEN = 'mesh-token-current';
const calls: Array<{ url: string; headers: Record<string, string> }> = [];

const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  calls.push({ url: target, headers });
  if (headers['x-service-token'] !== MESH_TOKEN) {
    return new Response(JSON.stringify({ success: false }), { status: 401 });
  }
  return new Response(
    JSON.stringify({
      data: {
        quoteNumber: 'Q-1',
        name: 'Quote one', status: 'SENT', notes: 'Internal negotiation memo',
        currency: 'EGP', companyLogo: 'https://example.test/private',
        subtotal: '100',
        total: '100',
        lineItems: [{ productName: 'Thing', quantity: 1, unitPrice: '100', total: '100' }],
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
});

let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', MESH_TOKEN);
  vi.stubEnv('FINANCE_SERVICE_URL', 'http://finance-service.test');
  vi.stubGlobal('fetch', fetchStub);
  app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  await registerInternalDocumentRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GET /api/v1/internal/documents/quotes/:quoteId/pdf', () => {
  it('reads the quote through finance internal and renders the same template', async () => {
    calls.length = 0;
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/documents/quotes/quote_1/pdf',
      headers: { 'x-service-token': MESH_TOKEN, 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(calls).toHaveLength(1);
    const html = vi.mocked(htmlToPdf).mock.calls[0]?.[0];
    expect(html).toContain('EGP');
    expect(html).toContain('100');
    expect(html).not.toContain('Internal negotiation memo');
    expect(html).not.toContain('example.test');
    expect(calls[0].url).toBe('http://finance-service.test/api/v1/internal/quotes/quote_1');
    expect(calls[0].headers['x-tenant-id']).toBe('tenant_1');
  });

  it('refuses without the service token and reads nothing', async () => {
    calls.length = 0;
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/documents/quotes/quote_1/pdf',
      headers: { 'x-tenant-id': 'tenant_1' },
    });

    expect(res.statusCode).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('refuses without a tenant header rather than guessing one', async () => {
    calls.length = 0;
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/internal/documents/quotes/quote_1/pdf',
      headers: { 'x-service-token': MESH_TOKEN },
    });

    expect(res.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
