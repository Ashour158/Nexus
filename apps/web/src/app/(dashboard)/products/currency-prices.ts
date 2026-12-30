import type { Product } from '@/hooks/use-products';
import { currencyDigits } from '@/lib/currency';

export const documentCurrencies = [...new Set(['USD','EUR','GBP','EGP','AED','SAR','QAR','KWD',
  ...(process.env.NEXT_PUBLIC_NEXUS_FINANCE_LEDGER_CURRENCIES ?? '').split(',')
    .map(c => c.trim()).filter(c => /^[A-Z]{3}$/.test(c) && currencyDigits(c) !== 2)])];

type Offer = {
  currency: string;
  listPrice: number;
  floor?: number;
  cost?: number;
  salesStart?: string;
  salesEnd?: string;
};

export function currencyPrices(product?: Pick<Product,'customFields'>): Offer[] {
  const offers = product?.customFields?.currencyPrices;
  return Array.isArray(offers) ? offers.filter(offer => typeof offer?.currency === 'string' &&
    Number.isFinite(offer.listPrice) && offer.listPrice > 0) : [];
}

export function priceIn(product: Pick<Product,'currency'|'listPrice'|'customFields'|'isActive'>,
  currency: string, day = new Date().toISOString().slice(0,10)) {
  function active(from: unknown, to: unknown) {
    return (!from || String(from) <= day) && (!to || String(to) >= day);
  }
  if (product.isActive === false || !active(product.customFields?.salesStart, product.customFields?.salesEnd)) return;
  if (product.currency === currency) return product.listPrice;
  const offer = currencyPrices(product).find(entry => entry.currency === currency && active(entry.salesStart, entry.salesEnd));
  if (offer) return String(offer.listPrice);
}
