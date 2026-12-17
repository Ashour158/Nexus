import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerRevenueDocumentRoutes } from './revenue-documents.routes.js';
import { BrowserRenderError } from '../lib/pdf/browser-renderer.js';
import type { BrowserRenderer } from '../lib/pdf/browser-renderer.js';
import type { DocumentParty } from '../lib/pdf/revenue-document.js';

/**
 * Which renderer prints a document, over HTTP.
 *
 * The rule: the document's locale decides the layout, and text the in-process
 * writer cannot print also goes to the browser. A browser that is missing or
 * broken never fails the download — it falls back and says so in a header.
 */

const TENANT = 'tenant_docs';
const SELLER = { name: 'Nexus Demo Trading LLC', addressLines: ['14 Corniche El Nil, Cairo'] };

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

function fakePrisma() {
  return {
    quote: { findFirst: async () => quoteRow },
    invoice: { findFirst: async () => null },
    account: { findFirst: async () => ({ id: 'acc_1', country: 'EG' }) },
  };
}

const BROWSER_PDF = Buffer.from('%PDF-1.7\nchromium\n%%EOF\n');

async function appWith(
  options: {
    browser?: BrowserRenderer | null;
    buyer?: DocumentParty;
    defaultLocale?: string;
  } = {}
) {
  const app = Fastify();
  app.decorateRequest('user', null, []);
  app.addHook('preHandler', async (request) => {
    (request as unknown as { user: unknown }).user = {
      sub: 'user_1',
      tenantId: TENANT,
      permissions: [PERMISSIONS.QUOTES.READ],
    };
  });
  await registerRevenueDocumentRoutes(app, fakePrisma() as never, {
    seller: () => SELLER,
    directory: { buyer: async () => options.buyer ?? { name: 'Delta Logistics SAE' } },
    browser: options.browser === undefined ? null : options.browser,
    defaultLocale: options.defaultLocale,
  });
  return app;
}

describe('document rendering choice', () => {
  it('prints a right-to-left document on the browser and says which renderer ran', async () => {
    const render = vi.fn(async (_html: string) => BROWSER_PDF);
    const app = await appWith({ browser: { render } });
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf?locale=ar-EG' });

    expect(res.statusCode).toBe(200);
    expect(render).toHaveBeenCalledOnce();
    expect(render.mock.calls[0][0]).toContain('dir="rtl"');
    expect(res.headers['x-nexus-document-renderer']).toBe('browser');
    expect(res.headers['x-nexus-document-direction']).toBe('rtl');
    expect(res.headers['x-nexus-document-locale']).toBe('ar-EG');
    expect(res.headers['x-nexus-document-browser-trigger']).toBe('rtl-locale');
    expect(res.headers['x-nexus-document-degraded']).toBeUndefined();
    expect(res.rawPayload.equals(BROWSER_PDF)).toBe(true);
    await app.close();
  });

  it('takes the locale from Accept-Language when the query says nothing', async () => {
    const render = vi.fn(async (_html: string) => BROWSER_PDF);
    const app = await appWith({ browser: { render } });
    const res = await app.inject({
      method: 'GET',
      url: '/quotes/q1/document.pdf',
      headers: { 'accept-language': 'ar-EG,ar;q=0.9,en;q=0.8' },
    });
    expect(res.headers['x-nexus-document-renderer']).toBe('browser');
    expect(res.headers['x-nexus-document-locale']).toBe('ar-EG');
    await app.close();
  });

  it('falls back to the in-process renderer when the browser fails, and marks it degraded', async () => {
    const app = await appWith({
      browser: {
        render: async () => {
          throw new BrowserRenderError('browser-unavailable', 'connection refused');
        },
      },
    });
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf?locale=ar-EG' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-nexus-document-renderer']).toBe('in-process');
    expect(res.headers['x-nexus-document-degraded']).toBe('true');
    expect(res.headers['x-nexus-document-degraded-reason']).toBe('browser-unavailable');
    expect(res.rawPayload.subarray(0, 8).toString()).toBe('%PDF-1.4');
    await app.close();
  });

  it('does not 500 when the browser times out', async () => {
    const app = await appWith({
      browser: {
        render: async () => {
          throw new BrowserRenderError('browser-timeout', 'timed out');
        },
      },
    });
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf?locale=ar-EG' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-nexus-document-degraded-reason']).toBe('browser-timeout');
    await app.close();
  });

  it('sends an English document with an Arabic customer name to the browser', async () => {
    const render = vi.fn(async (_html: string) => BROWSER_PDF);
    const app = await appWith({
      browser: { render },
      buyer: { name: 'شركة دلتا للخدمات اللوجستية', addressLines: ['الجيزة'] },
    });
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf?locale=en-GB' });

    expect(render).toHaveBeenCalledOnce();
    expect(res.headers['x-nexus-document-renderer']).toBe('browser');
    expect(res.headers['x-nexus-document-direction']).toBe('ltr');
    expect(res.headers['x-nexus-document-browser-trigger']).toBe('unrepresentable-text');
    expect(render.mock.calls[0][0]).toContain('شركة دلتا');
    await app.close();
  });

  it('keeps a plain English document in-process and never calls the browser', async () => {
    const render = vi.fn(async (_html: string) => BROWSER_PDF);
    const app = await appWith({ browser: { render } });
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf' });

    expect(render).not.toHaveBeenCalled();
    expect(res.headers['x-nexus-document-renderer']).toBe('in-process');
    expect(res.headers['x-nexus-document-degraded']).toBeUndefined();
    expect(res.rawPayload.toString('latin1')).toContain('Delta Logistics SAE');
    await app.close();
  });

  it('renders in-process and degrades when no browser is configured at all', async () => {
    const app = await appWith({ browser: null });
    const res = await app.inject({ method: 'GET', url: '/quotes/q1/document.pdf?locale=ar' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-nexus-document-renderer']).toBe('in-process');
    expect(res.headers['x-nexus-document-degraded-reason']).toBe('browser-not-configured');
    await app.close();
  });
});
