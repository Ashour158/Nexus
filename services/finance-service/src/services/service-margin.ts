import { z } from 'zod';
import type { Invoice } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { CpqPricingResultEx } from '../cpq/pricing-engine.js';
import type { FinancePrisma } from '../prisma.js';
import { Money, precision } from '../lib/settlement-engine.js';
import { catalogPrices, productAvailability } from './product-window.js';
import { creditLines } from './invoice-credits.js';

const snapshot = z.object({
  currency: z.string(),
  lines: z.array(z.object({
    productId: z.string().min(1), quantity: z.number().int().positive(),
    cost: z.string().regex(/^\d+(\.\d{1,3})?$/),
  })).min(1),
});

// The aggregate CPQ margin can omit missing costs. Validate every line against
// its own price source and currency before retaining a quote-time cost basis.
export async function snapshotServiceCosts(db: FinancePrisma, tenantId: string, currency: string, pricing: CpqPricingResultEx) {
  const margins = pricing.lineMargins;
  if (!margins || !pricing.items.length || margins.length !== pricing.items.length) return undefined;
  const ids = pricing.items.map(item => item.productId);
  const [catalog, vendors] = await Promise.all([
    db.product.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, cost: true, currency: true, customFields: true } }),
    db.vendorProduct.findMany({ where: { tenantId, currency, productId: { in: ids }, isActive: true },
      select: { productId: true, currency: true, costPrice: true, isPreferred: true } }),
  ]);
  const lines: { productId: string; quantity: number; cost: string }[] = [];
  for (const [i, item] of pricing.items.entries()) {
    const margin = margins[i];
    if (!margin || margin.productId !== item.productId || margin.cost == null || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) return undefined;
    const possible = vendors.filter(v => v.productId === item.productId);
    const preferred = possible.filter(v => v.isPreferred);
    const sources = preferred.length ? preferred : possible;
    const product = catalog.find(p => p.id === item.productId);
    if (!product) return undefined;
    const alternate = product.currency !== currency;
    const offer = alternate ? catalogPrices(product.customFields, product.currency).find(price => price.currency === currency) : undefined;
    if (alternate && (!offer || productAvailability(offer) || productAvailability(product.customFields))) return undefined;
    if (!alternate && (sources.length > 1 || (sources[0] && sources[0].currency !== currency))) return undefined;
    const unit = offer ? offer.cost : sources[0] ? sources[0].costPrice : product.cost;
    if (unit == null) return undefined;
    const cost = new Money(unit.toString()).times(item.quantity);
    if (!cost.eq(margin.cost) || cost.lt(0)) return undefined;
    lines.push({ productId: item.productId, quantity: item.quantity, cost: cost.toFixed(3) });
  }
  return { currency, lines };
}

// This is a contribution estimate, not recognized profit. A credit reverses
// revenue only. No recovery of delivered costs can be assumed from a credit.
export function serviceMargin(invoice: Pick<Invoice, 'currency' | 'total' | 'taxAmount' | 'creditedAmount' | 'lineItems'>,
  evidence: unknown, credits: { netAmount: { toString(): string }; taxAmount: { toString(): string } }[]) {
  const basis = snapshot.safeParse(evidence);
  const items = invoice.lineItems;
  if (!basis.success || basis.data.currency !== invoice.currency || !Array.isArray(items) ||
    basis.data.lines.length !== items.length) return null;
  try {
    const charges = creditLines(invoice);
    let cost = new Money(0);
    for (const [i, line] of basis.data.lines.entries()) {
      const item = items[i];
      if (!item || typeof item !== 'object' || Array.isArray(item) || item.productId !== line.productId ||
        !new Money(String(item.quantity)).eq(line.quantity)) return null;
      cost = cost.plus(line.cost);
    }
    const credited = credits.reduce((sum, c) => sum.plus(c.netAmount.toString()), new Money(0));
    const tax = credits.reduce((sum, c) => sum.plus(c.taxAmount.toString()), new Money(0));
    const net = charges.reduce((sum, c) => sum.plus(c.net), new Money(0)).minus(credited);
    if (credited.lt(0) || tax.lt(0) || tax.gt(invoice.taxAmount.toString()) || net.lt(0) ||
      !credited.plus(tax).eq(invoice.creditedAmount.toString())) return null;
    const digits = precision(invoice.currency);
    return { currency: invoice.currency, netRevenue: net.toFixed(digits),
      quotedCost: cost.toFixed(digits), contribution: net.minus(cost).toFixed(digits) };
  } catch {
    return null;
  }
}
