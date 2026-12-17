import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerInternalPortalRoutes } from './internal-portal.routes.js';

afterEach(() => { vi.unstubAllEnvs(); });

it('serves only the bound quote package and revokes download when it expires', async () => {
  const secret = 'test-internal-service-token-for-package-only';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', secret);
  const quote = { quoteNumber: 'Q1', accountId: 'customer', contactId: 'buyer', currency: 'EUR', total: 55,
    sentAt: new Date(), expiresAt: new Date(Date.now() + 60000),
    customFields: { deliveryPackage: { documentId: 'doc', quoteVersion: 4 } },
  };
  const doc = { id: 'doc', contentBase64: Buffer.from('quote').toString('base64'), format: 'PDF', renderData: { quoteVersion: 4 } };
  const db = { quote: { findFirst: () => quote }, quoteDocument: { findFirst: () => doc } };
  const app = Fastify();
  await registerInternalPortalRoutes(app, db as never, {} as never);
  const read = (grant?: string) => app.inject({ method: 'GET', url: '/api/v1/internal/quote-delivery/q1',
    headers: { 'x-service-token': secret, 'x-tenant-id': 'workspace', ...(grant ? { 'x-package-grant': grant } : {}) } });
  const info = await read();
  expect(info.statusCode, info.body).toBe(200);
  const grant = info.json().data.signature;
  expect((await read(grant)).body).toBe('quote');
  expect((await read('x'.repeat(43))).statusCode).toBe(401);
  doc.renderData.quoteVersion = 3;
  expect((await read(grant)).statusCode).toBe(404);
  doc.renderData.quoteVersion = 4;
  quote.expiresAt = new Date(0);
  expect((await read(grant)).statusCode).toBe(404);
  await app.close();
});
