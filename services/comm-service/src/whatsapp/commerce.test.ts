import { beforeEach, describe, expect, it, vi } from 'vitest';
import { approveCommerceQuote, snapshotCommerceQuote } from './commerce.js';

const call = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async original => ({
  ...await original<typeof import('@nexus/service-utils')>(), callInternalService: call,
}));

const input = {
  tenantId: 'tenant', quoteId: 'quote', senderE164: '+966550000001', messageId: 'message-1',
  quoteHash: 'a'.repeat(64), approvedAt: '2025-04-01T12:00:00.000Z', otpVerified: true,
};
const issued = { invoiceId: 'invoice', invoiceNumber: 'INV-1', orderId: 'order' };
const cleared = { ...issued, clearanceId: 'uuid', status: 'CLEARED' };
const checkout = { ...cleared, paymentUrl: 'https://payment.example/pay' };

describe('trusted WhatsApp checkout bridge', () => {
  beforeEach(() => { call.mockReset(); });

  it('returns the finance-bound phone and commercial revision to the challenge issuer', async () => {
    const snapshot = {
      quoteId: 'quote', quoteNumber: 'Q1', accountId: 'buyer', contactId: 'contact',
      quoteHash: input.quoteHash, recipientPhone: input.senderE164, currency: 'SAR', total: '15.10',
    };
    call.mockResolvedValue({ data: snapshot });
    expect(await snapshotCommerceQuote('tenant', 'quote')).toEqual(snapshot);
    await expect(snapshotCommerceQuote('tenant', 'another')).rejects.toThrow(/identity/);
  });

  it('only sends the verified evidence and requires three matching receipts', async () => {
    await expect(approveCommerceQuote({ ...input, otpVerified: false })).rejects.toThrow(/Verify/);
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({ data: issued }).mockResolvedValueOnce({ data: cleared })
      .mockResolvedValueOnce({ data: checkout });
    expect(await approveCommerceQuote(input)).toEqual(checkout);
    const { tenantId, quoteId, ...body } = input;
    expect(call.mock.calls.map(([request]) => request)).toEqual(['approve', 'clear', 'link'].map(step =>
      expect.objectContaining({ method: 'POST', service: 'finance-service', tenantId, body,
        path: '/api/v1/internal/whatsapp/quotes/' + quoteId + '/' + step })));
  });

  it.each([{ status: 'SUBMITTED' }, { invoiceId: 'another' }, { orderId: 'another' }])(
    'stops before requesting a payment link on invalid clearance %o', async changes => {
      call.mockResolvedValueOnce({ data: issued }).mockResolvedValueOnce({ data: { ...cleared, ...changes } });
      await expect(approveCommerceQuote(input)).rejects.toThrow();
      expect(call).toHaveBeenCalledTimes(2);
    });

  it.each([{ clearanceId: 'another' }, { paymentUrl: 'http://insecure.example' }])(
    'withholds a mismatched or insecure payment link %o', async changes => {
      call.mockResolvedValueOnce({ data: issued }).mockResolvedValueOnce({ data: cleared })
        .mockResolvedValueOnce({ data: { ...checkout, ...changes } });
      await expect(approveCommerceQuote(input)).rejects.toThrow();
    });
});
