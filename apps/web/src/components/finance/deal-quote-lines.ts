import type { DealProduct } from '@/hooks/use-deal-products';

export interface QuoteDraftLine {
  key: string;
  productId: string;
  productName: string;
  quantity: number;
  listPrice: number;
  unitPrice: number;
  fromDeal?: boolean;
  sourceTerms?: string;
}

// Preserve separate negotiated lines even when the same SKU appears twice.
export function dealQuoteLines(products: DealProduct[], currency: string): QuoteDraftLine[] {
  return products.flatMap(line => {
    const quantity = Number(line.quantity);
    const listPrice = Number(line.unitPrice);
    const discount = Number(line.discountPercent ?? 0);
    if (!line.productId || (line.currency && line.currency !== currency) ||
        !Number.isSafeInteger(quantity) || quantity < 1 || !Number.isFinite(listPrice) || listPrice < 0 ||
        !Number.isFinite(discount) || discount < 0 || discount > 100) return [];
    return [{
      sourceTerms: JSON.stringify([line.productId, quantity, listPrice, discount, currency]),
      key: 'deal:' + line.id, productId: line.productId, productName: line.name, quantity, listPrice,
      unitPrice: Number((listPrice * (1 - discount / 100)).toFixed(6)), fromDeal: true,
    }];
  });
}

export function staleDealLines(products: DealProduct[], currency: string, lines: QuoteDraftLine[]) {
  const current = new Map(dealQuoteLines(products, currency).map(row => [row.key, row.sourceTerms]));
  return lines.filter(line => line.fromDeal && (!current.has(line.key) || current.get(line.key) !== line.sourceTerms));
}

export function dealLineExceptions(products: DealProduct[], currency: string, lines: QuoteDraftLine[]) {
  const included = new Set(lines.map(line => line.key));
  return products.filter(item => !included.has('deal:' + item.id)).map(item => ({
    id: item.id, name: item.name,
    reason: !item.productId ? 'No catalog link' : item.currency && item.currency !== currency ?
      'Currency is ' + item.currency : !dealQuoteLines([item], currency).length ?
      'Invalid quantity, price or discount' : 'Removed from quote',
  }));
}

export function pricingItems(lines: QuoteDraftLine[]) {
  return lines.map(line => ({
    productId: line.productId, quantity: line.quantity,
    manualOverridePrice: line.fromDeal || line.unitPrice !== line.listPrice ? line.unitPrice : undefined,
  }));
}
