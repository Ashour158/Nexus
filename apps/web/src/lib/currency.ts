export const SUPPORTED_CURRENCIES = [
  { code: 'USD', symbol: '$', name: 'US Dollar' },
  { code: 'EUR', symbol: '€', name: 'Euro' },
  { code: 'GBP', symbol: '£', name: 'British Pound' },
  { code: 'AED', symbol: 'د.إ', name: 'UAE Dirham' },
  { code: 'SAR', symbol: '﷼', name: 'Saudi Riyal' },
  { code: 'EGP', symbol: 'E£', name: 'Egyptian Pound' },
  { code: 'CAD', symbol: 'C$', name: 'Canadian Dollar' },
  { code: 'AUD', symbol: 'A$', name: 'Australian Dollar' },
  { code: 'JPY', symbol: '¥', name: 'Japanese Yen' },
  { code: 'CNY', symbol: '¥', name: 'Chinese Yuan' },
] as const;

export type CurrencyCode = (typeof SUPPORTED_CURRENCIES)[number]['code'];

export function currencyDigits(currency: string): number {
  return ['KWD', 'BHD', 'OMR'].includes(currency) ? 3 : ['JPY', 'KRW'].includes(currency) ? 0 : 2;
}

export function formatCurrency(
  amount: number,
  currency: string = 'USD',
  locale: string = 'en-US'
): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: Number.isInteger(amount) ? 0 : currencyDigits(currency),
      maximumFractionDigits: currencyDigits(currency),
    }).format(amount);
  } catch {
    const sym = SUPPORTED_CURRENCIES.find((c) => c.code === currency)?.symbol ?? currency;
    return `${sym}${amount.toLocaleString()}`;
  }
}

export function getCurrencySymbol(currency: string): string {
  return SUPPORTED_CURRENCIES.find((c) => c.code === currency)?.symbol ?? currency;
}
