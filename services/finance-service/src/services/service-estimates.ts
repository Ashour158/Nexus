import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BusinessRuleError, NotFoundError, NexusError } from '@nexus/service-utils';
import { check, checkOrderAmounts, Money, precision } from '../lib/settlement-engine.js';
import { creditLines } from './invoice-credits.js';
import type { Prisma, SalesOrder, ServiceEstimate } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';

const caseRecord = z.object({ id: z.string(), accountId: z.string(), tenantId: z.string(), status: z.string(),
  resolvedAt: z.string().datetime().nullable(), updatedAt: z.string().datetime() });
export const serviceTicket = z.string().cuid();

export async function verifyServiceTicket(tenantId: string, ticketId: string, accountId: string,
  authorization: string | undefined, completed = false) {
  if (!authorization) throw new NotFoundError('Ticket', ticketId);
  const origin = (process.env.TICKET_SERVICE_URL || 'http://ticket-service:3029').replace(/\/$/, '');
  const result = await fetch(origin + '/api/v1/tickets/' + encodeURIComponent(ticketId), {
    headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!result || result.status >= 500) throw new NexusError('TICKET_UNAVAILABLE', 'Cannot verify service history. Retry shortly.', 503);
  if (!result.ok) throw new NotFoundError('Ticket', ticketId);
  const row = caseRecord.safeParse((await result.json() as { data?: unknown }).data);
  if (!row.success || row.data.id !== ticketId || row.data.tenantId !== tenantId || row.data.accountId !== accountId) {
    throw new BusinessRuleError('Select a deal for the same customer as the service ticket.');
  }
  if (completed && (!row.data.resolvedAt || !['RESOLVED', 'CLOSED'].includes(row.data.status))) {
    throw new BusinessRuleError('Resolve the service ticket before authorizing billing.');
  }
  return row.data;
}

function digest(order: SalesOrder) {
  return createHash('sha256').update(JSON.stringify([order.tenantId, order.accountId, order.quoteId, order.id,
    order.currency, order.subtotal, order.total, order.discountAmount, order.taxAmount, order.lineItems, order.customFields])).digest('hex');
}

// Called under the order lock. A status flag alone cannot prove the quantities
// were delivered. A replacement keeps one unit active; an outright return does not.
export async function reconcileServiceDelivery(tx: Prisma.TransactionClient, order: SalesOrder) {
  checkOrderAmounts(order);
  const charges = creditLines(order);
  const deliveries = await tx.orderFulfillment.findMany({
    where: { tenantId: order.tenantId, orderId: order.id, status: { in: ['PARTIAL', 'FULFILLED'] } },
    select: { deliveredQtyByLine: true, units: { select: { id: true, retiredAt: true, replacesUnitId: true } } },
  });
  const delivered = new Map<string, InstanceType<typeof Money>>();
  for (const row of deliveries) {
    const replaced = new Set(row.units.map(unit => unit.replacesUnitId));
    check(row.units.every(unit => !unit.retiredAt || replaced.has(unit.id)),
      'Reconcile returned units before billing service work.');
    for (const [lineId, value] of Object.entries(row.deliveredQtyByLine ?? {})) {
      const quantity = new Money(String(value));
      check(quantity.isFinite() && quantity.gt(0), 'Invalid delivered quantity.');
      delivered.set(lineId, quantity.plus(delivered.get(lineId) ?? 0));
    }
  }
  check(Array.isArray(order.lineItems) && order.lineItems.length > 0, 'Missing service charges.');
  let gross = new Money(0);
  for (const [index, row] of order.lineItems.entries()) {
    check(row && typeof row === 'object' && !Array.isArray(row), 'Invalid service line.');
    const key = String(row.id ?? row.lineId ?? row.productId ?? row.sku ?? ('line-' + index));
    const quantity = new Money(String(row.quantity ?? row.qty ?? 0));
    check(delivered.get(key)?.eq(quantity), 'Service quantity does not match confirmed delivery.');
    delivered.delete(key);
    const list = new Money(String(row.listPrice ?? row.unitPrice ?? -1)).times(quantity).toDP(precision(order.currency));
    check(list.gte(charges[index]!.net), 'Service charge exceeds list price.');
    gross = gross.plus(list);
  }
  check(!delivered.size && gross.eq(order.subtotal.toString()), 'Service subtotal and deliveries do not reconcile.');
}

export function assertServiceBilling(order: SalesOrder, estimate?: ServiceEstimate | null) {
  if (!estimate) return;
  if (!estimate.approvedAt || estimate.orderId !== order.id || estimate.approvalDigest !== digest(order) ||
    !['FULFILLED', 'CLOSED'].includes(order.status)) {
    throw new BusinessRuleError('An independent approver must release this completed service order before billing.');
  }
}

export async function approveServiceBilling(db: FinancePrisma, tenantId: string, orderId: string, actorId: string,
  authorization: string | undefined, expectedUpdatedAt: string) {
  const snapshot = await db.salesOrder.findFirst({ where: { tenantId, id: orderId } });
  if (!snapshot?.quoteId) throw new NotFoundError('Service order', orderId);
  const estimate = await db.serviceEstimate.findFirst({ where: { tenantId, quoteId: snapshot.quoteId, accountId: snapshot.accountId } });
  if (!estimate) throw new NotFoundError('Service estimate', orderId);
  const ticket = await verifyServiceTicket(tenantId, estimate.ticketId, snapshot.accountId, authorization, true);
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${orderId} FOR UPDATE`;
    const order = await tx.salesOrder.findFirst({ where: { tenantId, id: orderId, quoteId: estimate.quoteId, accountId: estimate.accountId } });
    if (!order || order.updatedAt.toISOString() !== expectedUpdatedAt || !['FULFILLED', 'CLOSED'].includes(order.status)) {
      throw new BusinessRuleError('Refresh and review the completed order before approval.');
    }
    if (actorId === estimate.requestedById || actorId === order.ownerId) {
      throw new BusinessRuleError('A different approver must authorize this service order.');
    }
    const quote = await tx.quote.findFirst({ where: { tenantId, id: estimate.quoteId, accountId: order.accountId } });
    if (!quote || quote.status !== 'CONVERTED' || !quote.acceptedAt || quote.currency !== order.currency ||
      order.total.gt(quote.total) || !order.total.gt(0) || (quote.approvalRequired && quote.approvalStatus !== 'APPROVED')) {
      throw new BusinessRuleError('Verify accepted customer terms and quote approvals before billing.');
    }
    await reconcileServiceDelivery(tx, order);
    const current = await tx.serviceEstimate.findFirstOrThrow({ where: { tenantId, id: estimate.id } });
    if (current.approvedAt) {
      assertServiceBilling(order, current);
      return { approvedAt: current.approvedAt, replay: true };
    }
    const approvedAt = new Date();
    await tx.serviceEstimate.update({ where: { tenantId, id: estimate.id, approvedAt: null }, data: {
      approvedById: actorId, orderId, approvedAt, approvalDigest: digest(order), resolutionAt: new Date(ticket.resolvedAt!),
    } });
    return { approvedAt, replay: false };
  });
}
