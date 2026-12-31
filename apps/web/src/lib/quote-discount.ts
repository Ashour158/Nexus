import { Decimal } from 'decimal.js';
import { currencyDigits, quoteDiscount } from '@nexus/shared-types/quote-discount';

const Money = Decimal.clone({ precision: 48, rounding: Decimal.ROUND_HALF_UP });

export function previewQuoteDiscount(
  quote: { subtotal?: string; currency?: string; discountAmount?: string; discountTotal?: string },
  percent: number,
) {
  const { subtotal, currency = 'USD' } = quote;
  const current = quote.discountAmount ?? quote.discountTotal ?? '0';
  if (!subtotal || !/^\d+(?:\.\d+)?$/.test(subtotal) || !/^\d+(?:\.\d+)?$/.test(current)) return null;
  const digits = currencyDigits(currency);
  const gross = new Money(subtotal);
  if (!gross.gt(0) || gross.dp() > digits || !(percent >= 0.01 && percent <= 80)) return null;
  const { discountAmount, net } = quoteDiscount(Money, subtotal, percent, currency);
  return {
    discountAmount: discountAmount.toFixed(digits),
    net: net.toFixed(digits),
    increasesDiscount: discountAmount.gt(current),
  };
}
