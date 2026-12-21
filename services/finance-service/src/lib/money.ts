import { precision } from './settlement-engine.js';
import { Decimal } from 'decimal.js';

/**
 * Money helpers.
 *
 * Every monetary amount that reaches a document, an invoice row or a payment
 * ledger is rounded here and nowhere else, with one rounding mode
 * (`ROUND_HALF_UP`) at the document currency’s scale. Mixed rounding rules are
 * how a line-item total stops agreeing with its own subtotal.
 */
export const MONEY_SCALE = 2;

export type MoneyInput = Decimal | number | string | null | undefined;

/** Convert any accepted money input into a Decimal without losing precision. */
export function toDecimal(value: MoneyInput): Decimal {
  if (value === null || value === undefined) return new Decimal(0);
  if (value instanceof Decimal) return value;
  return new Decimal(value.toString());
}

/** Round to the currency scale using half-up (what a customer expects on a bill). */
export function roundMoney(value: MoneyInput, currency = 'USD'): Decimal {
  return toDecimal(value).toDecimalPlaces(precision(currency), Decimal.ROUND_HALF_UP);
}

/** Rounded numeric value — the shape stored in Prisma `Decimal(18,2)` columns. */
export function moneyNumber(value: MoneyInput): number {
  return roundMoney(value).toNumber();
}

/** `1234.5 -> "1,234.50"`; used by document renderers and API responses. */
export function formatMoney(value: MoneyInput, opts: { symbol?: string; currency?: string } = {}): string {
  const rounded = roundMoney(value, opts.currency);
  const negative = rounded.isNegative();
  const abs = rounded.abs().toFixed(precision(opts.currency));
  const parts = abs.split('.');
  const whole = parts[0] ?? '0';
  const cents = parts[1] ?? '00';
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = precision(opts.currency) ? grouped + '.' + cents : grouped;
  const withSymbol = opts.symbol ? opts.symbol + ' ' + body : body;
  return negative ? '-' + withSymbol : withSymbol;
}

/**
 * Sum amounts as Decimals and return the rounded total. Summing floats is what
 * makes `subtotal + tax !== total` by a cent.
 */
export function sumMoney(values: MoneyInput[]): Decimal {
  return roundMoney(values.reduce<Decimal>((acc, v) => acc.plus(toDecimal(v)), new Decimal(0)));
}

/**
 * Allocate a rounded total across weights so the parts add back to the total
 * exactly (largest-remainder method). Used for tax breakdowns and for splitting
 * a discount across lines without losing a cent.
 */
export function allocate(total: MoneyInput, weights: number[]): Decimal[] {
  const target = roundMoney(total);
  const totalWeight = weights.reduce((a, b) => a + Math.max(0, b), 0);
  if (totalWeight <= 0) return weights.map(() => new Decimal(0));

  const raw = weights.map((w) => target.times(Math.max(0, w)).div(totalWeight));
  const floored = raw.map((r) => r.toDecimalPlaces(MONEY_SCALE, Decimal.ROUND_DOWN));
  const remainder = target.minus(
    floored.reduce<Decimal>((a, b) => a.plus(b), new Decimal(0))
  );
  const cents = remainder.times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();

  // Hand the leftover cents to the largest fractional parts first.
  const order = raw
    .map((r, i) => ({ i, frac: r.minus(floored[i] as Decimal).toNumber() }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);

  const out = floored.slice();
  for (let n = 0; n < Math.abs(cents); n += 1) {
    const idx = (order[n % order.length] as { i: number }).i;
    out[idx] = (out[idx] as Decimal).plus(cents > 0 ? 0.01 : -0.01);
  }
  return out;
}
