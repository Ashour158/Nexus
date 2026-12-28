import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { BusinessRuleError, currentInternalServiceToken, NotFoundError, NexusError } from '@nexus/service-utils';
import { check, checkOrderAmounts, Money, precision } from '../lib/settlement-engine.js';
import { creditLines } from './invoice-credits.js';
import type { Prisma, SalesOrder, ServiceEstimate } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';

const sourceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const deskCase = z.object({
  caseId: sourceId, contactId: sourceId.optional(),
});
export const deskSource = deskCase.extend({
  deskTenantId: sourceId, pairId: sourceId, epoch: z.number().int().positive(),
}).strict();

export type DeskSource = z.infer<typeof deskSource>;
const verifiedCase = deskSource.extend({
  coverage: z.object({
    state: z.enum(['NONE','APPROVED','REJECTED','PENDING','REVOKED']),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  accountId: sourceId, status: sourceId, number: z.union([z.string().min(1).max(80), z.number().int()]),
  resolvedAt: z.string().datetime().nullish(), updatedAt: z.string().datetime(),
}).strip();

export function deskKey(source: DeskSource): string {
  // Keep the original unique constraint. Neither a grant rotation nor a
  // customer reassignment can be used to bill the same Desk case twice.
  return 'desk:' + source.deskTenantId + ':' + source.caseId;
}

export async function verifyDeskCase(accountId: string, ref: z.infer<typeof deskCase>,
  authorization?: string, bound?: DeskSource, completed = false, billing?: ServiceEstimate) {
  if ((!authorization && !billing) || !sourceId.safeParse(accountId).success) throw new NotFoundError('Desk case', ref.caseId);
  const origin = (process.env.CRM_SERVICE_URL || 'http://crm-service:3001').replace(/\/$/, '');
  const query = new URLSearchParams({ caseId: ref.caseId });
  if (ref.contactId) query.set('contactId', ref.contactId);
  let url = origin + '/api/v1/accounts/' + encodeURIComponent(accountId) + '/desk/service-case?' + query;
  const headers: Record<string,string> = {};
  if (billing) {
    const { tenantId,requestedById } = billing;
    const secret = process.env.DESK_BILLING_SECRET;
    let service: string;
    try { service = currentInternalServiceToken(); }
    catch { throw new BusinessRuleError('Configure Desk billing verification before issuing.'); }
    if (!secret || !requestedById) throw new BusinessRuleError('Configure Desk billing verification before issuing.');
    const timestamp = String(Date.now());
    query.set('requesterId',requestedById);
    url = origin + '/internal/accounts/' + encodeURIComponent(accountId) + '/desk/billing-check?' + query;
    headers['x-service-token'] = service;
    headers['x-tenant-id'] = tenantId;
    headers['x-desk-timestamp'] = timestamp;
    headers['x-desk-signature'] = createHmac('sha256',secret)
      .update(JSON.stringify([timestamp,tenantId,accountId,ref.caseId,ref.contactId ?? '',requestedById])).digest('hex');
  } else headers.authorization = authorization!;
  const unavailable = () => new NexusError('DESK_UNAVAILABLE', 'Cannot verify Desk service history. Retry shortly.', 503);
  const response = await fetch(url, {
    headers, redirect: 'error', signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!response || response.status >= 500 || response.status === 429) throw unavailable();
  if (!response.ok) throw new NotFoundError('Desk case', ref.caseId);
  const envelope = z.object({ success: z.literal(true), data: verifiedCase }).safeParse(await response.json().catch(() => null));
  if (!envelope.success) throw unavailable();
  const current = envelope.data.data;
  if (current.accountId !== accountId || current.contactId !== ref.contactId || current.caseId !== ref.caseId ||
      (bound && (current.pairId !== bound.pairId || current.epoch !== bound.epoch ||
        current.deskTenantId !== bound.deskTenantId || current.caseId !== bound.caseId || current.contactId !== bound.contactId))) {
    throw new BusinessRuleError('The Desk connection changed. Review the case and customer before continuing.');
  }
  if (completed && (!current.resolvedAt || Date.parse(current.resolvedAt) > Date.now() ||
      !['RESOLVED', 'CLOSED'].includes(current.status))) {
    throw new BusinessRuleError('Resolve the Desk case before authorizing billing.');
  }
  const { caseId, contactId, pairId, epoch, deskTenantId } = current;
  return { source: { caseId, ...(contactId && { contactId }), pairId, epoch, deskTenantId },
    coverage: current.coverage, number: current.number, status: current.status, resolvedAt: current.resolvedAt };
}

function assertBillable(coverage: z.infer<typeof verifiedCase>['coverage'], revision?: string | null) {
  check(['NONE','REJECTED'].includes(coverage.state), 'Resolve warranty coverage before charging for this work.');
  if (revision !== undefined) check(revision === coverage.revision, 'Warranty coverage changed. Review the service estimate.');
}

// Work may begin before resolution, but never on stale customer or coverage evidence.
export async function verifyBeforeService(db: Pick<Prisma.TransactionClient, 'serviceEstimate'>,
  document: {tenantId:string; accountId:string; quoteId?:string|null}) {
  const {tenantId, accountId, quoteId} = document;
  if (!quoteId) return;
  const release = await db.serviceEstimate.findFirst({where:{tenantId,quoteId}});
  if (!release) return;
  check(release.accountId === accountId, 'Review the account on the service estimate.');
  await verifyServiceClearance(release, false);
}

export async function verifyServiceClearance(release: ServiceEstimate, completed = true) {
  if (!release.deskSource) return;
  const ref = deskSource.parse(release.deskSource);
  check(deskKey(ref) === release.ticketId, 'Review the service estimate source.');
  const current = await verifyDeskCase(release.accountId,ref,undefined,ref,completed,release);
  assertBillable(current.coverage,release.coverageRevision);
  if (completed) check(Date.parse(current.resolvedAt!) === release.resolutionAt?.getTime(), 'Case resolution changed. Review the service estimate.');
}

// A correctly scoped Desk case cannot be used to quote into a different deal.
// Keep the caller identity so CRM record sharing also applies to both lookups.
export async function verifyDeskQuote(source: DeskSource,
  quote: { accountId: string; dealId: string; contactId?: string }, authorization?: string) {
  if (!quote.contactId || (source.contactId && source.contactId !== quote.contactId)) {
    throw new BusinessRuleError('Choose the confirmed buyer for this Desk case.');
  }
  const current = await verifyDeskCase(quote.accountId, source, authorization, source);
  assertBillable(current.coverage);
  if (!authorization) throw new NotFoundError('Desk case', source.caseId);
  const origin = (process.env.CRM_SERVICE_URL || 'http://crm-service:3001').replace(/\/$/, '');
  const unavailable = () => new NexusError('CRM_UNAVAILABLE', 'Cannot verify the deal and buyer. Retry shortly.', 503);
  await Promise.all([['deals', quote.dealId], ['contacts', quote.contactId]].map(async ([kind, id]) => {
    const response = await fetch(origin + '/api/v1/' + kind + '/' + encodeURIComponent(id!), {
      headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (!response || response.status >= 500 || response.status === 429) throw unavailable();
    if (!response.ok) throw new NotFoundError('CRM record', id!);
    const linked = z.object({ success: z.literal(true), data: z.object({
      id: z.literal(id!), accountId: z.literal(quote.accountId),
      ...(kind === 'deals' && { status: z.literal('OPEN') }),
    }) }).safeParse(await response.json().catch(() => null));
    if (!linked.success) throw new BusinessRuleError('Choose an open deal and active buyer for the same Desk account.');
  }));
  return current.coverage.revision;
}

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
  const remote = estimate.deskSource == null ? null : deskSource.parse(estimate.deskSource);
  if (remote && deskKey(remote) !== estimate.ticketId) throw new BusinessRuleError('Review the service estimate source.');
  const ticket = remote
    ? await verifyDeskCase(snapshot.accountId, remote, authorization, remote, true)
    : await verifyServiceTicket(tenantId, estimate.ticketId, snapshot.accountId, authorization, true);
  if ('coverage' in ticket) assertBillable(ticket.coverage, estimate.coverageRevision);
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
