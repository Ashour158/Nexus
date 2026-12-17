import { describe, expect, it, vi, beforeEach } from 'vitest';
import { publicCapture, publicSend } from './public-revenue.js';

const approval = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async original => ({
  ...await original<typeof import('@nexus/service-utils')>(), callInternalService: approval,
}));

const ctx = { audit: { actor: { tenantId: 't', userId: 'api-token:key' } } } as never;
const body = { approvalRequestId: 'approval' };
const payment = { ...body, amount: '12.34', reference: 'payment-42', currency: 'SAR', method: 'WIRE' };
const grant = (module: string, data: object, overrides = {}) => {
  approval.mockResolvedValue({ data: { data: [{
    id: 'approval', tenantId: 't', status: 'APPROVED', recordId: 'record', module, requestedBy: 'rep',
    steps: [{ approverId: 'manager', actionedAt: '2026-01-03T00:00:00Z', status: 'APPROVED' }],
    data: { tokenId: 'key', ...data }, ...overrides,
  }] } });
};
const quote = { id: 'record', status: 'DRAFT', version: 4, approvalLevel: 1, requiredApprovalLevel: 1 };
const db = {
  quote: { findFirst: vi.fn(async () => quote) },
  invoice: { findFirst: vi.fn(async () => ({ id: 'record', currency: 'SAR' })) },
  payment: { findFirst: vi.fn() },
};
const commercial = { sendQuote: vi.fn(async () => ({ id: 'record', status: 'SENT', quoteNumber: 'Q1' })) };
const invoices = { recordPayment: vi.fn(async () => ({ id: 'p', status: 'COMPLETED', amount: '12.34' })) };

describe('public revenue approvals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.payment.findFirst.mockResolvedValue(null);
  });

  it('delegates a specific approved revision through the normal quote lifecycle', async () => {
    grant('quote.send', { quoteVersion: 4 });
    await expect(publicSend(db as never, commercial as never, ctx, 'record', body))
      .resolves.toMatchObject({ id: 'record', status: 'SENT' });
    expect(approval).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 't', path: '/api/v1/internal/approval/requests?module=quote.send&recordId=record&limit=1',
    }));
    expect(commercial.sendQuote).toHaveBeenCalledWith(ctx, 'record', expect.objectContaining({
      approvedQuoteVersion: 4, approvalRequestId: 'approval', idempotencyKey: 'public-send:approval',
    }));
  });

  it.each([
    { status: 'PENDING' }, { tenantId: 'other' }, { module: 'invoice.payment.capture' }, { recordId: 'different' },
    { data: { tokenId: 'key', quoteVersion: 3 } }, { data: { tokenId: 'another', quoteVersion: 4 } }, { steps: [] },
  ])('blocks unmatched approval %o', async overrides => {
    grant('quote.send', { quoteVersion: 4 }, overrides);
    await expect(publicSend(db as never, commercial as never, ctx, 'record', body)).rejects.toMatchObject({ statusCode: 403 });
    expect(commercial.sendQuote).not.toHaveBeenCalled();
  });

  it('records only the approved payment and deduplicates a subsequent capture', async () => {
    grant('invoice.payment.capture', payment);
    const result = await publicCapture(db as never, invoices as never, ctx, 'record', payment);
    expect(result).toMatchObject({ id: 'p', status: 'COMPLETED', amount: '12.34' });
    expect(invoices.recordPayment).toHaveBeenCalledWith('t', 'record', expect.objectContaining({
      gateway: 'PUBLIC_API', gatewayRef: 'approval', amount: 12.34, reference: payment.reference,
    }));
    db.payment.findFirst.mockResolvedValue({ ...payment, ...result, gateway: 'PUBLIC_API', gatewayRef: 'approval' });
    expect(await publicCapture(db as never, invoices as never, ctx, 'record', payment)).toEqual(result);
    expect(invoices.recordPayment).toHaveBeenCalledTimes(1);
  });

  it.each([{ amount: '12.35' }, { currency: 'EGP' }, { reference: 'other' }, { method: 'ACH' }])(
    'rejects a substituted payment %o', async change => {
      grant('invoice.payment.capture', payment);
      await expect(publicCapture(db as never, invoices as never, ctx, 'record', { ...payment, ...change }))
        .rejects.toMatchObject({ statusCode: 403 });
      expect(invoices.recordPayment).not.toHaveBeenCalled();
    });
});
