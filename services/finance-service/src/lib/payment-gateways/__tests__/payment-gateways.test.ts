import { describe, expect, it } from 'vitest';
import {
  MoyasarPaymentAdapter,
  TapPaymentAdapter,
  computeTapHashstring,
  fromMinorUnits,
  getRegionalPaymentGateway,
  signMoyasarWebhookPayload,
  toMinorUnits,
} from '../index.js';

describe('Regional Payment Gateways (Moyasar & Tap)', () => {
  it('converts 2-decimal and 3-decimal MENA currencies to exact minor units with Decimal.js', () => {
    expect(toMinorUnits(19.99, 'SAR')).toBe(1999);
    expect(fromMinorUnits(1999, 'SAR')).toBe(19.99);

    expect(toMinorUnits('12.345', 'KWD')).toBe(12345);
    expect(fromMinorUnits(12345, 'KWD')).toBe(12.345);

    expect(toMinorUnits(100.5, 'BHD')).toBe(100500);
    expect(fromMinorUnits(100500, 'BHD')).toBe(100.5);
  });

  it('creates simulated Moyasar payment link in non-production when secret key is absent', async () => {
    const adapter = new MoyasarPaymentAdapter();
    const res = await adapter.createPaymentLink({
      tenantId: 'tnt_1',
      invoiceId: 'inv_1',
      invoiceNumber: 'INV-KSA-2026-000001',
      amount: 2300.5,
      currency: 'SAR',
      description: 'Annual Subscription',
    });

    expect(res.provider).toBe('MOYASAR');
    expect(res.simulated).toBe(true);
    expect(res.amountMinor).toBe(230050);
    expect(res.amount).toBe(2300.5);
    expect(res.paymentUrl).toContain('checkout.moyasar.com');
  });

  it('verifies valid Moyasar HMAC-SHA256 webhooks and rejects tampered payloads', () => {
    const adapter = new MoyasarPaymentAdapter();
    const secret = 'moyasar_whsec_test_123';
    const rawBody = JSON.stringify({
      id: 'evt_moy_1',
      type: 'payment_paid',
      data: {
        id: 'pay_moy_99',
        status: 'paid',
        amount: 230050,
        currency: 'SAR',
        source: { type: 'creditcard', company: 'mada' },
        metadata: {
          tenantId: 'tnt_1',
          invoiceId: 'inv_1',
          invoiceNumber: 'INV-KSA-2026-000001',
        },
      },
    });
    const sig = signMoyasarWebhookPayload(rawBody, secret);

    const verified = adapter.verifyWebhook({
      rawBody,
      headers: { 'x-moyasar-signature': sig },
      secret,
    });
    expect(verified.status).toBe('PAID');
    expect(verified.amount).toBe(2300.5);
    expect(verified.tenantId).toBe('tnt_1');
    expect(verified.invoiceId).toBe('inv_1');
    expect(verified.paymentMethod).toBe('mada');

    expect(() =>
      adapter.verifyWebhook({
        rawBody: rawBody.replace('230050', '999999'),
        headers: { 'x-moyasar-signature': sig },
        secret,
      })
    ).toThrow(/Invalid Moyasar webhook signature/);
  });

  it('creates Tap Payments charge link and verifies Tap hashstring HMAC-SHA256', async () => {
    const adapter = new TapPaymentAdapter();
    const link = await adapter.createPaymentLink({
      tenantId: 'tnt_2',
      invoiceId: 'inv_2',
      invoiceNumber: 'INV-UAE-2026-000007',
      amount: 5250,
      currency: 'AED',
      description: 'Enterprise License',
    });
    expect(link.provider).toBe('TAP');
    expect(link.amountMinor).toBe(525000);
    expect(link.paymentUrl).toContain('checkout.tap.company');

    const secret = 'sk_test_tap_secret_456';
    const bodyObj = {
      id: 'chg_TS02A123',
      status: 'CAPTURED',
      amount: 5250,
      currency: 'AED',
      reference: {
        gateway: 'gw_001',
        payment: 'pay_002',
        transaction: 'inv_2',
        order: 'INV-UAE-2026-000007',
      },
      transaction: { created: '1765910000000' },
      source: { payment_method: 'APPLE_PAY' },
      metadata: {
        tenantId: 'tnt_2',
        invoiceId: 'inv_2',
        invoiceNumber: 'INV-UAE-2026-000007',
      },
    };
    const hashstring = computeTapHashstring(
      {
        id: bodyObj.id,
        amount: bodyObj.amount,
        currency: bodyObj.currency,
        gatewayReference: bodyObj.reference.gateway,
        paymentReference: bodyObj.reference.payment,
        status: bodyObj.status,
        created: bodyObj.transaction.created,
      },
      secret
    );

    const verified = adapter.verifyWebhook({
      rawBody: JSON.stringify(bodyObj),
      headers: { hashstring },
      secret,
    });
    expect(verified.status).toBe('PAID');
    expect(verified.amount).toBe(5250);
    expect(verified.invoiceId).toBe('inv_2');
    expect(verified.tenantId).toBe('tnt_2');
    expect(verified.paymentMethod).toBe('APPLE_PAY');

    expect(() =>
      adapter.verifyWebhook({
        rawBody: JSON.stringify({ ...bodyObj, amount: 1 }),
        headers: { hashstring },
        secret,
      })
    ).toThrow(/Invalid Tap Payments webhook hashstring/);
  });

  it('resolves gateways by provider name', () => {
    expect(getRegionalPaymentGateway('moyasar').provider).toBe('MOYASAR');
    expect(getRegionalPaymentGateway('TAP').provider).toBe('TAP');
    expect(() => getRegionalPaymentGateway('UNKNOWN')).toThrow(/Unsupported/);
  });
});
