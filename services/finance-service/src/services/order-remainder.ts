import { reconcileManualOrder } from '../lib/manual-order.js';
import type { Prisma, SalesOrder } from '../../../../node_modules/.prisma/finance-client/index.js';
import { check, checkDocumentCurrency, checkOrderAmounts, Money, precision } from '../lib/settlement-engine.js';

// Caller holds the order lock shared by invoicing and delivery. Preserve the
// original order in the audit entry and post only the delivered quantities.
export async function deliveredOrder(tx: Prisma.TransactionClient, order: SalesOrder) {
  const { tenantId, id: orderId, currency } = order;
  checkDocumentCurrency(currency);
  checkOrderAmounts(order);
  reconcileManualOrder(order);
  check(order.status === 'FULFILLING', 'A partial delivery is required.');
  const where = { tenantId, orderId };
  check(!await tx.invoice.findFirst({ where: { ...where, status: { not: 'VOID' } } }) &&
    !await tx.paymentSchedule.findFirst({ where: {
      tenantId, OR: [{ orderId }, ...(order.quoteId ? [{ quoteId: order.quoteId }] : [])],
    } }), 'Reconcile invoices and payment schedules before cancelling the remainder.');
  const delivered = new Map<string, InstanceType<typeof Money>>();
  const deliveries = await tx.orderFulfillment.findMany({ where: { ...where, status: { not: 'CANCELLED' } } });
  for (const delivery of deliveries) {
    check(delivery.status !== 'PENDING', 'Resolve pending deliveries first.');
    for (const [key, value] of Object.entries(delivery.deliveredQtyByLine ?? {})) {
      const qty = new Money(String(value));
      check(qty.isFinite() && qty.gt(0), 'Invalid delivered quantity.');
      delivered.set(key, qty.plus(delivered.get(key) ?? 0));
    }
  }
  const scale = precision(currency);
  const lines: Prisma.InputJsonObject[] = [];
  const changes: { id: string; ordered: string; delivered: string; cancelled: string }[] = [];
  let original = new Money(0), originalTax = new Money(0), originalNet = new Money(0);
  let gross = new Money(0), tax = new Money(0), net = new Money(0);
  check(Array.isArray(order.lineItems), 'Missing order lines.');
  for (const [i, row] of order.lineItems.entries()) {
    check(row && typeof row === 'object' && !Array.isArray(row), 'Invalid order line.');
    const id = String(row.id ?? row.lineId ?? row.productId ?? row.sku ?? ('line-' + i));
    const ordered = new Money(String(row.quantity ?? row.qty ?? 0));
    const qty = delivered.get(id) ?? new Money(0);
    check(ordered.gt(0) && qty.lte(ordered) && !changes.some(line => line.id === id),
      'Delivery history must match unique order lines.');
    delivered.delete(id);
    const list = new Money(String(row.listPrice ?? row.unitPrice ?? -1));
    const unit = new Money(String(row.unitPrice ?? -1));
    const lineGross = list.mul(ordered).toDP(scale);
    const lineNet = row.listPrice != null ? new Money(String(row.lineTotal ?? row.total ?? unit.mul(ordered).toDP(scale))) :
      lineGross.minus(lineGross.times(String(row.discountPercent ?? 0)).div(100).toDP(scale));
    const lineTax = new Money(String(row.taxAmount ?? lineNet.times(String(row.taxPercent ?? 0)).div(100).toDP(scale)));
    check(list.gte(0) && unit.gte(0) && lineNet.gte(0) && lineGross.gte(lineNet) && lineTax.gte(0),
      'Reconcile prices and taxes before cancelling.');
    original = original.plus(lineGross);
    originalNet = originalNet.plus(lineNet);
    originalTax = originalTax.plus(lineTax);
    changes.push({ id, ordered: ordered.toString(), delivered: qty.toString(), cancelled: ordered.minus(qty).toString() });
    if (qty.isZero()) continue;
    const amount = lineNet.mul(qty).div(ordered).toDP(scale);
    const vat = lineTax.mul(qty).div(ordered).toDP(scale);
    const retained = list.mul(qty).toDP(scale);
    gross = gross.plus(retained);
    net = net.plus(amount);
    tax = tax.plus(vat);
    lines.push({ ...row, id, quantity: qty.toNumber(), ...(row.qty != null && { qty: qty.toNumber() }),
      listPrice: list.toNumber(), unitPrice: amount.div(qty).toNumber(),
      discountAmount: retained.minus(amount).div(qty).toNumber(), taxAmount: vat.toNumber(),
      total: amount.toNumber(), lineTotal: amount.toNumber() } as Prisma.InputJsonObject);
  }
  check(!delivered.size && lines.length && changes.some(c => c.cancelled !== '0') &&
    original.eq(order.subtotal.toString()) && original.minus(originalNet).eq(order.discountAmount.toString()) &&
    originalTax.eq(order.taxAmount.toString()), 'Original order, tax and deliveries must reconcile.');
  const totals = { subtotal: gross.toFixed(scale), taxAmount: tax.toFixed(scale),
    discountAmount: gross.minus(net).toFixed(scale), total: net.plus(tax).toFixed(scale) };
  checkOrderAmounts({ ...totals, currency });
  return { totals, lines, changes, fulfillmentIds: deliveries.map(d => d.id) };
}
