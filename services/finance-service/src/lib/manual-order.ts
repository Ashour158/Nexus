import { check, checkOrderAmounts, Money, precision } from './settlement-engine.js';

type Order = {
  currency: string; subtotal: unknown; discountAmount: unknown; taxAmount: unknown; total: unknown;
  lineItems: unknown; quoteId?: string | null; customFields?: unknown;
};

function number(value: unknown, field: string) {
  check((typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'string' && /^\d{1,16}(?:\.\d{1,16})?$/.test(value)), 'Invalid order line ' + field + '.');
  const n = new Money(value);
  check(n.gte(0) && n.lt('10000000000000'), 'Invalid order line ' + field + '.');
  return n;
}

// Manual entries use either a gross unit price with a percentage discount,
// or list and net prices. Never accept independent financial totals.
export function reconcileManualOrder(order: Order) {
  if (order.quoteId?.trim()) return; // CPQ prices come from the accepted quote.
  checkOrderAmounts(order);
  const rows = order.lineItems;
  check(Array.isArray(rows) && rows.length > 0, 'At least one order line is required.');
  const scale = precision(order.currency);
  const fields = order.customFields;
  // Remainder posting apportions already rounded amounts; the audit marker is
  // reserved to the server and cannot be provided by a manual create or edit.
  const retained = !!(fields && typeof fields === 'object' && 'remainderCancellation' in fields && fields.remainderCancellation);
  let subtotal = new Money(0), discounts = new Money(0), taxes = new Money(0);
  for (const row of rows) {
    check(row && typeof row === 'object' && !Array.isArray(row), 'Invalid order line.');
    const qty = number(row.quantity ?? row.qty, 'quantity');
    check(qty.gt(0) && qty.dp() <= 8 && (row.qty === undefined || qty.eq(number(row.qty,'quantity'))),
      'Use a positive quantity on each order line.');
    check(row.currency === undefined || row.currency === order.currency, 'Line currency must match the order.');
    const unit = number(row.unitPrice, 'unit price');
    const list = number(row.listPrice ?? row.unitPrice, 'list price');
    const rate = number(row.discountPercent ?? 0, 'discount');
    const vat = number(row.taxPercent ?? 0, 'tax');
    check(list.dp() <= scale && (retained || unit.dp() <= scale) && list.gte(unit) && rate.lte(100) && vat.lte(100),
      'Check the line prices, currency precision, discount and tax rates.');
    const gross = list.mul(qty).toDP(scale);
    const discounted = gross.minus(gross.mul(rate).div(100).toDP(scale));
    const net = row.listPrice == null ? discounted : unit.mul(qty).toDP(scale);
    check(retained || row.discountPercent === undefined || net.eq(discounted), 'Line discount and net price disagree.');
    const tax = retained ? number(row.taxAmount, 'tax amount') : net.mul(vat).div(100).toDP(scale);
    for (const field of ['total', 'lineTotal']) {
      check(row[field] === undefined || net.eq(number(row[field], field)), 'Line total must equal the price after discount.');
    }
    check(row.taxAmount === undefined || tax.eq(number(row.taxAmount,'tax amount')), 'Line tax must match the tax rate.');
    if (row.discountAmount !== undefined && !retained) {
      const amount = number(row.discountAmount, 'discount amount');
      check((row.listPrice == null ? amount : amount.mul(qty).toDP(scale)).eq(gross.minus(net)),
        'Line discount must match the price reduction.');
    }
    subtotal = subtotal.plus(gross);
    discounts = discounts.plus(gross.minus(net));
    taxes = taxes.plus(tax);
  }
  check(subtotal.eq(String(order.subtotal)) && discounts.eq(String(order.discountAmount)) && taxes.eq(String(order.taxAmount)),
    'Order amounts must reconcile to quantities, prices, discounts and tax on the lines.');
}
