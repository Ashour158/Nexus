import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerRevenueDocumentRoutes } from './revenue-documents.routes.js';

/**
 * Document download over HTTP. Proves the route wires the stored row to the PDF
 * writer, that the buyer block comes from the directory (not from a fake field on
 * the finance row), and that a caller without the permission is refused.
 */

const TENANT = 'tenant_docs';

const SELLER = {
  name: 'Nexus Demo Trading LLC',
  addressLines: ['14 Corniche El Nil, Cairo'],
  taxId: 'EG-100',
};

const quoteRow = {
  id: 'q1',
  tenantId: TENANT,
  quoteNumber: 'Q-2026-0001',
  status: 'SENT',
  currency: 'EGP',
  subtotal: '1000.00',
  discountAmount: '0.00',
  taxAmount: '140.00',
  total: '1140.00',
  accountId: 'acc_1',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  lineItems: [{ description: 'Licence', quantity: 1, unitPrice: 1000, taxPercent: 14, total: 1000 }],
};

const invoiceRow = {
  ...quoteRow,
  id: 'inv1',
  invoiceNumber: 'INV-2026-0001',
  status: 'SENT',
  paidAmount: null,
};

function fakePrisma() {
  return {
    quote: { findFirst: async ({ where }: { where: { id: string } }) => (where.id === 'q1' ? quoteRow : null) },
    invoice: {
      findFirst: async ({ where }: { where: { id: string } }) => (where.id === 'inv1' ? invoiceRow : null),
    },
    account: { findFirst: async () => ({ id: 'acc_1', country: 'EG' }) },
  };
}

async function appWith(permissions: string[]) {
  const app = Fastify();
  app.decorateRequest('user', null, []);
  app.addHook('preHandler', async (request) => {
    (request as unknown as { user: unknown }).user = {
      sub: 'user_1',
      tenantId: TENANT,
      permissions,
    };
  });
  await registerRevenueDocumentRoutes(app, fakePrisma() as never, {
    seller: () => SELLER,
    directory: {
      buyer: async () => ({
        name: 'Delta Logistics SAE',
        addressLines: ['9 Giza St, Giza', 'Egypt'],
        taxId: 'EG-999',
      }),
    },
  });
  return app;
}

describe('GET /quotes/:id/document.pdf', () => {
  it('returns a PDF for a stored quote', async () => {
    const app = await appWith([PERMISSIONS.QUOTES.READ]);
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('inline; filename="Q-2026-0001.pdf"');
    expect(res.rawPayload.subarray(0, 8).toString()).toBe('%PDF-1.4');
    expect(res.rawPayload.toString('latin1')).toContain('Delta Logistics SAE');
    await app.close();
  });

  it('404s for an unknown quote', async () => {
    const app = await appWith([PERMISSIONS.QUOTES.READ]);
    const res = await app.inject({ method: 'GET', url: '/quotes/nope/document.pdf' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('403s without the quotes read permission', async () => {
    const app = await appWith([]);
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf' });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('GET /invoices/:id/document.pdf', () => {
  it('returns a PDF for a stored invoice', async () => {
    const app = await appWith([PERMISSIONS.INVOICES.READ]);
    const res = await app.inject({ method: 'GET', url: '/invoices/inv1/document.pdf' });
    expect(res.statusCode).toBe(200);
    const text = res.rawPayload.toString('latin1');
    expect(text).toContain('INVOICE');
    expect(text).toContain('INV-2026-0001');
    await app.close();
  });

  it('falls back to the account identifier when the directory has no buyer', async () => {
    const app = Fastify();
    app.decorateRequest('user', null, []);
    app.addHook('preHandler', async (request) => {
      (request as unknown as { user: unknown }).user = {
        sub: 'user_1',
        tenantId: TENANT,
        permissions: [PERMISSIONS.INVOICES.READ],
      };
    });
    await registerRevenueDocumentRoutes(app, fakePrisma() as never, {
      seller: () => SELLER,
      directory: { buyer: async () => null },
    });
    const res = await app.inject({ method: 'GET', url: '/invoices/inv1/document.pdf' });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.toString('latin1')).toContain('Account acc_1');
    await app.close();
  });
});
