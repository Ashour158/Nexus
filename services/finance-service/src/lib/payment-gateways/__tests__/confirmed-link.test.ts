import { Decimal } from 'decimal.js';
import { expect, it, vi } from 'vitest';
import { bindTapCharge, requireConfirmedLink } from '../confirmed-link.js';
import type { PaymentLinkResult } from '../types.js';

const link: PaymentLinkResult = {
  provider: 'TAP', paymentUrl: 'https://checkout.example/pay', externalId: 'charge1',
  amount: 100, amountMinor: 10000, currency: 'SAR', status: 'INITIATED', simulated: false,
};

it('binds the exact confirmed Tap payment to the local invoice and tenant', async () => {
  const create = vi.fn();
  requireConfirmedLink(link, 'TAP', 'SAR', new Decimal(100));
  await bindTapCharge({ cpqTransitionLedger: { create } } as never, 'tenant-a', 'invoice-a', link);
  expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
    tenantId: 'tenant-a', entityId: 'charge1', idempotencyKey: 'TAP',
    result: { amountMinor: 10000, currency: 'SAR', invoiceId: 'invoice-a' },
  }) });
});

it('rejects simulated, malformed, unconfirmed or mismatched hosted checkout', () => {
  const changes: Partial<PaymentLinkResult>[] = [
    { paymentUrl: 'http://checkout.example/pay' }, { paymentUrl: 'invalid' }, { externalId: ' ' },
    { simulated: true }, { status: 'SIMULATED' }, { provider: 'MOYASAR' }, { currency: 'USD' },
    { amount: 110 }, { amountMinor: 10001 },
  ];
  for (const change of changes) {
    expect(() => requireConfirmedLink({ ...link, ...change }, 'TAP', 'SAR', new Decimal(100))).toThrow(/No live payment/);
  }
});
