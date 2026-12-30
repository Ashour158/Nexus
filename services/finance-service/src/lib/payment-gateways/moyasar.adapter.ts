import crypto from 'node:crypto';
import { Decimal } from 'decimal.js';
import { createHttpClient } from '@nexus/service-utils';
import {
  fromMinorUnits,
  toMinorUnits,
  type PaymentLinkRequest,
  type PaymentLinkResult,
  type RegionalPaymentGatewayAdapter,
  type VerifiedPaymentWebhook,
} from './types.js';

const DEFAULT_MOYASAR_API_URL = 'https://api.moyasar.com';

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Computes Moyasar HMAC-SHA256 webhook signature (hex) over the raw request body.
 */
export function signMoyasarWebhookPayload(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

export class MoyasarPaymentAdapter implements RegionalPaymentGatewayAdapter {
  readonly provider = 'MOYASAR' as const;

  async createPaymentLink(req: PaymentLinkRequest): Promise<PaymentLinkResult> {
    const currency = (req.currency || 'SAR').trim().toUpperCase();
    const amountDec = new Decimal(req.amount.toString());
    if (amountDec.lte(0)) {
      throw new Error('Payment link amount must be greater than zero');
    }

    const amountMinor = toMinorUnits(amountDec, currency);
    const secretKey = process.env.MOYASAR_SECRET_KEY;
    const baseUrl = process.env.MOYASAR_API_URL ?? DEFAULT_MOYASAR_API_URL;

    if (!secretKey) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('MOYASAR_SECRET_KEY is not configured — cannot create payment link in production');
      }
      const externalId = `moy_sim_${crypto.randomUUID().slice(0, 12)}`;
      return {
        provider: this.provider,
        externalId,
        paymentUrl: `https://checkout.moyasar.com/invoices/${externalId}?simulated=true`,
        amount: fromMinorUnits(amountMinor, currency),
        amountMinor,
        currency,
        status: 'SIMULATED',
        simulated: true,
      };
    }

    const client = createHttpClient({
      baseURL: baseUrl,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
      },
      timeoutMs: 15_000,
      // The provider may already have accepted a timed-out POST. Reconcile before replay.
      maxRetries: 0,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
    });

    const response = await client.post<{
      id: string;
      url: string;
      status: string;
      amount: number;
      currency: string;
    }>('/v1/invoices', {
      amount: amountMinor,
      currency,
      description: req.description || `Invoice ${req.invoiceNumber}`,
      callback_url: req.callbackUrl,
      success_url: req.successUrl,
      back_url: req.backUrl,
      expired_at: req.expiresAt,
      metadata: {
        tenantId: req.tenantId,
        invoiceId: req.invoiceId,
        invoiceNumber: req.invoiceNumber,
      },
    });

    if (response.amount !== amountMinor || response.currency?.toUpperCase() !== currency) {
      throw new Error('Moyasar returned a different or missing invoice amount or currency');
    }
    return {
      provider: this.provider,
      externalId: response.id,
      paymentUrl: response.url,
      amount: fromMinorUnits(response.amount ?? amountMinor, currency),
      amountMinor: response.amount ?? amountMinor,
      currency: (response.currency || currency).toUpperCase(),
      status: 'INITIATED',
      simulated: false,
    };
  }

  verifyWebhook(params: {
    rawBody: string;
    headers: Record<string, string | string[] | undefined>;
    secret?: string;
  }): VerifiedPaymentWebhook {
    const secret = params.secret ?? process.env.MOYASAR_WEBHOOK_SECRET;
    if (!secret) {
      throw new Error('MOYASAR_WEBHOOK_SECRET is not configured');
    }

    let payload: {
      id?: string;
      type?: string;
      secret_token?: string;
      data?: {
        id?: string;
        status?: string;
        amount?: number;
        currency?: string;
        source?: { type?: string; company?: string };
        metadata?: Record<string, unknown>;
      };
    };

    try {
      payload = JSON.parse(params.rawBody);
    } catch {
      throw new Error('Invalid Moyasar webhook JSON body');
    }

    const headerSig = readHeader(params.headers, 'x-moyasar-signature')?.trim();
    const expectedHmac = signMoyasarWebhookPayload(params.rawBody, secret);

    const hmacValid = headerSig ? safeEqual(headerSig.toLowerCase(), expectedHmac.toLowerCase()) : false;
    const tokenValid =
      typeof payload.secret_token === 'string' && payload.secret_token.length > 0
        ? safeEqual(payload.secret_token, secret)
        : false;

    if (!hmacValid && !tokenValid) {
      throw new Error('Invalid Moyasar webhook signature');
    }

    const data = payload.data ?? {};
    const currency = (data.currency ?? '').toUpperCase();
    const amountMinor = Number(data.amount ?? 0);
    const rawStatus = (data.status ?? '').toLowerCase();
    const status: VerifiedPaymentWebhook['status'] =
      rawStatus === 'paid' || rawStatus === 'captured'
        ? 'PAID'
        : rawStatus === 'refunded'
          ? 'REFUNDED'
          : rawStatus === 'failed'
            ? 'FAILED'
            : 'PENDING';

    const meta = data.metadata ?? {};
    return {
      provider: this.provider,
      eventId: payload.id ?? data.id ?? crypto.randomUUID(),
      externalPaymentId: data.id ?? '',
      status,
      amount: fromMinorUnits(amountMinor, currency),
      amountMinor,
      currency,
      tenantId: typeof meta.tenantId === 'string' ? meta.tenantId : undefined,
      invoiceId: typeof meta.invoiceId === 'string' ? meta.invoiceId : undefined,
      invoiceNumber: typeof meta.invoiceNumber === 'string' ? meta.invoiceNumber : undefined,
      reference: data.id,
      paymentMethod: data.source?.company ?? data.source?.type ?? 'MOYASAR',
    };
  }
}
