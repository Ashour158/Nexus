import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerRegionalPaymentsRoutes } from './regional-payments.routes.js';

vi.mock('../lib/payment-gateways/index.js', () => ({
  getRegionalPaymentGateway: () => ({
    verifyWebhook: () => ({
      tenantId: 'qa', invoiceId: 'i1', externalPaymentId: 'g1', eventId: 'event1',
      status: 'PAID', currency: 'EGP', amount: 400,
    }),
  }),
}));

it('only acknowledges the same receipt as a duplicate, even after settlement', async () => {
  const app = Fastify();
  const findFirst = vi.fn();
  const invoice = { findFirst: vi.fn().mockResolvedValue({ id: 'i1', status: 'PAID', currency: 'EGP' }) };
  const existing = { id: 'p1', invoiceId: 'i1', amount: 400, status: 'COMPLETED', currency: 'EGP' };
  await registerRegionalPaymentsRoutes(app, { payment: { findFirst }, invoice } as never, {} as never);
  const send = () => app.inject({ url: '/api/v1/webhooks/tap', method: 'POST', payload: {} });
  try {
    vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', undefined);
    expect((await send()).statusCode).toBe(503);
    vi.stubEnv('NEXUS_EXTERNAL_PROVIDERS_ENABLED', 'true');
    vi.stubEnv('NEXUS_TAP_ENABLED', 'true');
    vi.stubEnv('NEXUS_TAP_EVIDENCE_REF', '');
    expect((await send()).statusCode).toBe(503);
    vi.stubEnv('NEXUS_TAP_EVIDENCE_REF', 'local-fixture');
    findFirst.mockResolvedValueOnce(existing);
    const retry = await send();
    expect(retry.json().data).toMatchObject({ duplicate: true, paymentId: 'p1' });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 'qa', gatewayRef: 'tap:g1' } }));
    for (const change of [{ amount: 410 }, { invoiceId: 'i2' }, { currency: 'USD' }]) {
      findFirst.mockResolvedValueOnce({ ...existing, ...change });
      const mismatch = await send();
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json().error.code).toBe('PAYMENT_MISMATCH');
    }
    findFirst.mockResolvedValueOnce(null);
    const another = await send();
    expect(another.statusCode).toBe(409);
    expect(another.json().error.code).toBe('PAYMENT_AFTER_SETTLEMENT');
  } finally {
    vi.unstubAllEnvs();
    await app.close();
  }
});
