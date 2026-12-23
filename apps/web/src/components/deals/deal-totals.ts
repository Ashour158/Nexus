import type { Deal } from '@nexus/shared-types';
import { formatCurrency, parseDecimal } from '@/lib/format';

/** A view can include several currencies. Never label the sum with the first deal's currency. */
export function dealTotals(deals: Pick<Deal, 'amount' | 'currency'>[]): string {
  if (deals.some(deal => deal.amount == null)) return '—';
  const totals = new Map<string, number>();
  for (const deal of deals) {
    totals.set(deal.currency, (totals.get(deal.currency) ?? 0) + parseDecimal(deal.amount));
  }
  return Array.from(totals, ([currency, total]) => formatCurrency(total, currency)).join(' · ') || '—';
}
