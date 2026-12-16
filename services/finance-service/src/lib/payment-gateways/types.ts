import { Decimal } from 'decimal.js';

/**
 * Pluggable Regional Payment Gateway Adapter Contracts (v2.0 Day 4).
 *
 * Supports MENA-native rails (Mada, Apple Pay, KNET, Benefit, Visa/Mastercard)
 * via Moyasar (KSA flagship) and Tap Payments (GCC + Egypt pan-regional).
 */

export type RegionalPaymentProvider = 'MOYASAR' | 'TAP';

export type PaymentLinkRequest = {
  tenantId: string;
  invoiceId: string;
  invoiceNumber: string;
  /** Major currency amount (e.g. 2300.50 SAR). */
  amount: number | string | Decimal;
  currency: string;
  description: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  callbackUrl?: string;
  successUrl?: string;
  backUrl?: string;
  expiresAt?: string;
};

export type PaymentLinkResult = {
  provider: RegionalPaymentProvider;
  externalId: string;
  paymentUrl: string;
  amount: number;
  amountMinor: number;
  currency: string;
  status: 'INITIATED' | 'SIMULATED';
  simulated: boolean;
};

export type VerifiedPaymentWebhook = {
  provider: RegionalPaymentProvider;
  eventId: string;
  externalPaymentId: string;
  status: 'PAID' | 'FAILED' | 'REFUNDED' | 'PENDING';
  amount: number;
  amountMinor: number;
  currency: string;
  tenantId?: string;
  invoiceId?: string;
  invoiceNumber?: string;
  reference?: string;
  paymentMethod?: string;
};

export interface RegionalPaymentGatewayAdapter {
  readonly provider: RegionalPaymentProvider;
  createPaymentLink(req: PaymentLinkRequest): Promise<PaymentLinkResult>;
  verifyWebhook(params: {
    rawBody: string;
    headers: Record<string, string | string[] | undefined>;
    secret?: string;
  }): VerifiedPaymentWebhook;
}

/** Currencies that use 3 decimal places (1000 minor units per major unit). */
const THREE_DECIMAL_CURRENCIES = new Set(['KWD', 'BHD', 'OMR', 'JOD', 'TND', 'IQD', 'LYD']);

export function currencyMinorExponent(currency: string): 2 | 3 {
  return THREE_DECIMAL_CURRENCIES.has(currency.trim().toUpperCase()) ? 3 : 2;
}

/** Converts major units (e.g. 19.99 SAR or 12.345 KWD) to exact integer minor units using Decimal.js. */
export function toMinorUnits(amount: number | string | Decimal, currency: string): number {
  const exp = currencyMinorExponent(currency);
  const factor = new Decimal(10).pow(exp);
  return new Decimal(amount.toString())
    .times(factor)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

/** Converts integer minor units back to major decimal units using Decimal.js. */
export function fromMinorUnits(minorAmount: number | string, currency: string): number {
  const exp = currencyMinorExponent(currency);
  const factor = new Decimal(10).pow(exp);
  return new Decimal(minorAmount.toString())
    .div(factor)
    .toDecimalPlaces(exp, Decimal.ROUND_HALF_UP)
    .toNumber();
}
