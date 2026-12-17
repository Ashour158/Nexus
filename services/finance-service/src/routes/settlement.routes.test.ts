import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerSettlementRoutes } from './settlement.routes.js';

it('keeps proof review, cheque processing and withholding configuration behind their write permissions', async () => {
  const app = Fastify();
  const transact = vi.fn();
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {
    req.user = { tenantId: 'qa', sub: 'reader', permissions: ['invoices:read'] } as never;
  });
  await registerSettlementRoutes(app, { $transaction: transact } as never);
  try {
    for (const path of ['i/proofs/p/review', 'i/cheques', 'i/cheques/c/transition', 'withholding-rules']) {
      const response = await app.inject({ method: 'POST', url: '/api/v1/invoices/' + path, payload: {} });
      expect(response.statusCode).toBe(403);
    }
    const invalid = await app.inject({
      method: 'POST', url: '/api/v1/invoices/i/proofs', payload: {
        amount: '10.001', currency: 'USD', reference: 'ref', attachment: { storageKey: 'file', fileName: 'proof' },
      },
    });
    expect([400, 422]).toContain(invalid.statusCode);
    expect(transact).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
