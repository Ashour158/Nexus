import crypto from 'node:crypto';
import { Decimal } from 'decimal.js';
import { createHttpClient } from '@nexus/service-utils';
import {
  currencyMinorExponent,
  toMinorUnits,
  type PaymentLinkRequest,
  type PaymentLinkResult,
  type RegionalPaymentGatewayAdapter,
  type VerifiedPaymentWebhook,
} from './types.js';

const DEFAULT_TAP_API_URL = 'https://api.tap.company';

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
 * Computes Tap Payments webhook `hashstring` HMAC-SHA256 per Tap API v2 spec:
 * `x_id{id}x_amount{formattedAmount}x_currency{currency}x_gateway_reference{gw}x_payment_reference{pay}x_status{status}x_created{created}`
 */
export function computeTapHashstring(
  fields: {
    id: string;
    amount: number | string;
    currency: string;
    gatewayReference: string;
    paymentReference: string;
    status: string;
    created: string | number;
  },
  secretKey: string
): string {
  const exp = currencyMinorExponent(fields.currency);
  const formattedAmount = new Decimal(fields.amount.toString()).toFixed(exp);
  const toSign =
    `x_id${fields.id}` +
    `x_amount${formattedAmount}` +
    `x_currency${fields.currency.toUpperCase()}` +
    `x_gateway_reference${fields.gatewayReference}` +
    `x_payment_reference${fields.paymentReference}` +
    `x_status${fields.status}` +
    `x_created${fields.created}`;

  return crypto.createHmac('sha256', secretKey).update(toSign, 'utf8').digest('hex');
}

export class TapPaymentAdapter implements RegionalPaymentGatewayAdapter {
  readonly provider = 'TAP' as const;

  async createPaymentLink(req: PaymentLinkRequest): Promise<PaymentLinkResult> {
    const currency = (req.currency || 'SAR').trim().toUpperCase();
    const exp = currencyMinorExponent(currency);
    const amountDec = new Decimal(req.amount.toString()).toDecimalPlaces(
      exp,
      Decimal.ROUND_HALF_UP
    );
    if (amountDec.lte(0)) {
      throw new Error('Payment link amount must be greater than zero');
    }

    const amountMinor = toMinorUnits(amountDec, currency);
    const secretKey = process.env.TAP_SECRET_KEY;
    const baseUrl = process.env.TAP_API_URL ?? DEFAULT_TAP_API_URL;

    if (!secretKey) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('TAP_SECRET_KEY is not configured — cannot create Tap charge in production');
      }
      const externalId = `chg_sim_${crypto.randomUUID().slice(0, 12)}`;
      return {
        provider: this.provider,
        externalId,
        paymentUrl: `https://checkout.tap.company/?charge=${externalId}&simulated=true`,
        amount: amountDec.toNumber(),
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
        Authorization: `Bearer ${secretKey}`,
      },
      timeoutMs: 15_000,
      // The provider may already have accepted a timed-out POST. Reconcile before replay.
      maxRetries: 0,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 60_000 },
    });

    const response = await client.post<{
      id: string;
      status: string;
      amount: number;
      currency: string;
      transaction?: { url?: string };
    }>('/v2/charges', {
      amount: amountDec.toNumber(),
      currency,
      threeDSecure: true,
      description: req.description || `Invoice ${req.invoiceNumber}`,
      reference: {
        transaction: req.invoiceId,
        order: req.invoiceNumber,
      },
      metadata: {
        tenantId: req.tenantId,
        invoiceId: req.invoiceId,
        invoiceNumber: req.invoiceNumber,
      },
      customer: {
        first_name: req.customerName ?? 'Customer',
        email: req.customerEmail ?? 'billing@nexus-crm.local',
      },
      source: { id: 'src_all' },
      post: req.callbackUrl ? { url: req.callbackUrl } : undefined,
      redirect: req.successUrl ? { url: req.successUrl } : undefined,
    });

    const paymentUrl = response.transaction?.url;
    if (response.amount == null || !amountDec.eq(response.amount) || response.currency?.toUpperCase() !== currency) {
      throw new Error('Tap returned a different or missing charge amount or currency');
    }
    if (!paymentUrl) {
      throw new Error('Tap Payments charge response did not include a hosted checkout URL');
    }

    return {
      provider: this.provider,
      externalId: response.id,
      paymentUrl,
      amount: amountDec.toNumber(),
      amountMinor,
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
    const secret = params.secret ?? process.env.TAP_SECRET_KEY;
    if (!secret) {
      throw new Error('TAP_SECRET_KEY is not configured');
    }

    let payload: {
      id?: string;
      status?: string;
      amount?: number | string;
      currency?: string;
      reference?: { gateway?: string; payment?: string; transaction?: string; order?: string };
      transaction?: { created?: string | number };
      source?: { payment_method?: string };
      metadata?: Record<string, unknown>;
    };

    try {
      payload = JSON.parse(params.rawBody);
    } catch {
      throw new Error('Invalid Tap Payments webhook JSON body');
    }

    const receivedHash = readHeader(params.headers, 'hashstring')?.trim();
    if (!receivedHash) {
      throw new Error('Missing Tap Payments hashstring header');
    }

    const currency = (payload.currency ?? '').toUpperCase();
    const expectedHash = computeTapHashstring(
      {
        id: payload.id ?? '',
        amount: payload.amount ?? 0,
        currency,
        gatewayReference: payload.reference?.gateway ?? '',
        paymentReference: payload.reference?.payment ?? '',
        status: payload.status ?? '',
        created: payload.transaction?.created ?? '',
      },
      secret
    );

    if (!safeEqual(receivedHash.toLowerCase(), expectedHash.toLowerCase())) {
      throw new Error('Invalid Tap Payments webhook hashstring');
    }

    const rawStatus = (payload.status ?? '').toUpperCase();
    const status: VerifiedPaymentWebhook['status'] =
      rawStatus === 'CAPTURED' || rawStatus === 'PAID'
        ? 'PAID'
        : rawStatus === 'REFUNDED' || rawStatus === 'VOID'
          ? 'REFUNDED'
          : rawStatus === 'FAILED' || rawStatus === 'DECLINED' || rawStatus === 'CANCELLED'
            ? 'FAILED'
            : 'PENDING';

    const amountDec = new Decimal((payload.amount ?? 0).toString());
    const meta = payload.metadata ?? {};

    return {
      provider: this.provider,
      eventId: payload.id ?? crypto.randomUUID(),
      externalPaymentId: payload.id ?? '',
      status,
      amount: amountDec.toNumber(),
      amountMinor: toMinorUnits(amountDec, currency),
      currency,
      tenantId: typeof meta.tenantId === 'string' ? meta.tenantId : undefined,
      invoiceId:
        (typeof meta.invoiceId === 'string' ? meta.invoiceId : undefined) ??
        payload.reference?.transaction,
      invoiceNumber:
        (typeof meta.invoiceNumber === 'string' ? meta.invoiceNumber : undefined) ??
        payload.reference?.order,
      reference: payload.reference?.payment ?? payload.id,
      paymentMethod: payload.source?.payment_method ?? 'TAP',
    };
  }
}
