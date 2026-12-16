import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerInternalDocumentRoutes } from './internal.routes.js';
import { htmlToPdf } from '../services/pdf.service.js';

vi.mock('../services/pdf.service.js', () => ({
  htmlToPdf: vi.fn(async () => Buffer.from('fixture-pdf')),
}));

it('renders a quote in its own currency, omitting internal notes and external image references', async () => {
  const app = Fastify();
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture');
  try {
    await registerInternalDocumentRoutes(app);
    const response = await app.inject({
      method: 'POST', url: '/api/v1/internal/documents/portal-quote',
      headers: { 'x-service-token': 'fixture' },
      payload: {
        name: 'Renewal', quoteNumber: 'Q-42', currency: 'EGP', total: 440000, subtotal: 440000,
        discountAmount: 0, taxAmount: 0, notes: 'Internal review', companyLogo: 'https://example.test/private',
        lineItems: [{ productName: 'Service', quantity: 1, unitPrice: 440000, total: 440000 }],
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/pdf');
    const html = vi.mocked(htmlToPdf).mock.calls[0]?.[0];
    expect(html).toContain('EGP');
    expect(html).toContain('440000');
    expect(html).not.toContain('Internal review');
    expect(html).not.toContain('example.test');
  } finally {
    await app.close();
    vi.unstubAllEnvs();
  }
});
