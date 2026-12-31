/** Commercial document precision. Enabling a ledger currency remains a Finance decision. */
export function currencyDigits(currency = 'USD') {
  return ['KWD', 'BHD', 'OMR'].includes(currency) ? 3 : ['JPY', 'KRW'].includes(currency) ? 0 : 2;
}

// Both clients already supply a Decimal constructor. Keep the wire contract
// independent of their Decimal implementations and of global rounding settings.
interface QuoteDecimal<T, Rounding> {
  times(value: number): T;
  div(value: number): T;
  toDecimalPlaces(scale: number, rounding: Rounding): T;
  minus(value: T): T;
}

/** Round the concession first. Rounding the net instead reverses a midpoint. */
export function quoteDiscount<Rounding, T extends QuoteDecimal<T, Rounding>>(
  Money: { new(value: string): T; ROUND_HALF_UP: Rounding },
  subtotal: string,
  percent: number,
  currency: string,
) {
  const gross = new Money(subtotal);
  const discountAmount = gross.times(percent).div(100)
    .toDecimalPlaces(currencyDigits(currency), Money.ROUND_HALF_UP);
  return { discountAmount, net: gross.minus(discountAmount) };
}
