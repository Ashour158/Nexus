import { verifyBeforeService } from './service-estimates.js';
import { enqueueAsset } from '../workers/desk-assets.worker.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { withCreditGate } from '../use-cases/credit-gate.js';
import { processOrderMilestones } from './payment-schedules.service.js';
// ─── B1: Sales-Order fulfillment / delivery status ─────────────────────────
// CRM-level delivery tracking (partial + %-delivered + %-billed). NOT a WMS —
// no warehouse/bin/stock logistics. Each OrderFulfillment is one delivery event
// carrying a per-line delivered-quantity map; the order's own status advances as
// fulfillments progress (CONFIRMED → FULFILLING → FULFILLED). `percentBilled` is
// derived from the invoices linked to the order (Invoice.orderId).

import { Decimal } from 'decimal.js';
import type { EngineContext } from '@nexus/domain-core';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import { BusinessRuleError, NotFoundError, ValidationError } from '@nexus/service-utils';
import { Prisma, type OrderFulfillment } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';

export type OrderFulfillmentStatus = 'PENDING' | 'PARTIAL' | 'FULFILLED' | 'CANCELLED';

const unitText = z.string().trim().min(1).max(120);
export const deliveryUnits = z.array(z.object({
  lineId: unitText,
  manufacturer: unitText.toUpperCase(),
  serialNumber: unitText.toUpperCase(),
  site: z.string().trim().min(1).max(240),
  warrantyUntil: z.string().datetime().optional(),
  maintenanceIntervalDays: z.number().int().min(1).max(3650).optional(),
}).strict()).min(1).max(500);

export const unitRetirement = z.object({
  reason: z.string().trim().min(3).max(250),
  replacementSerial: unitText.toUpperCase().optional(),
}).strict();

export type CreateFulfillmentInput = {
  units?: z.infer<typeof deliveryUnits>;
  deliveredQtyByLine: Record<string, number>;
  status?: OrderFulfillmentStatus;
  deliveredAt?: string;
  reference?: string;
  carrier?: string;
  trackingNumber?: string;
  notes?: string;
};

export type UpdateFulfillmentInput = {
  deliveredQtyByLine?: Record<string, number>;
  status?: OrderFulfillmentStatus;
  deliveredAt?: string | null;
  reference?: string;
  carrier?: string;
  trackingNumber?: string;
  notes?: string;
};

type OrderRow = {
  id: string;
  tenantId: string;
  orderNumber: string;
  accountId: string;
  status: string;
  total: Prisma.Decimal;
  currency: string;
  lineItems: unknown;
};

type FulfillmentRow = {
  id: string;
  status: string;
  deliveredQtyByLine: unknown;
};

function actor(ctx: EngineContext) {
  return ctx.audit.actor;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Stable per-line key: prefer an explicit line id, else productId, else index. */
function lineKey(line: Record<string, unknown>, index: number): string {
  const id = line.id ?? line.lineId ?? line.productId ?? line.sku;
  return id != null && String(id).length > 0 ? String(id) : `line-${index}`;
}

/** Ordered-quantity map keyed the same way `deliveredQtyByLine` is expected to key. */
function orderedQtyByLine(lineItems: unknown): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  const lines = Array.isArray(lineItems) ? lineItems : [];
  lines.forEach((raw, index) => {
    const line = asRecord(raw);
    const qty = new Decimal(String(line.quantity ?? line.qty ?? 0) || 0);
    out.set(lineKey(line, index), qty);
  });
  return out;
}

function sanitizeDeliveredMap(value: unknown): Record<string, number> {
  const src = asRecord(value);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(src)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

/**
 * Derives delivery/billing progress for an order from its fulfillments and the
 * invoices linked to it. All quantity/money math uses decimal.js.
 */
export function computeProgress(
  order: OrderRow,
  fulfillments: FulfillmentRow[],
  invoicedTotal: Decimal
): {
  percentDelivered: number;
  percentBilled: number;
  totalOrderedQty: number;
  totalDeliveredQty: number;
} {
  const ordered = orderedQtyByLine(order.lineItems);
  let totalOrdered = new Decimal(0);
  for (const qty of ordered.values()) totalOrdered = totalOrdered.plus(qty);

  // Aggregate delivered qty per line across all non-cancelled fulfillments,
  // capping each line at its ordered quantity so over-delivery never pushes the
  // percentage above 100.
  const deliveredPerLine = new Map<string, Decimal>();
  for (const f of fulfillments) {
    if (f.status === 'CANCELLED' || f.status === 'PENDING') continue;
    const map = sanitizeDeliveredMap(f.deliveredQtyByLine);
    for (const [key, qty] of Object.entries(map)) {
      deliveredPerLine.set(key, (deliveredPerLine.get(key) ?? new Decimal(0)).plus(qty));
    }
  }

  let totalDelivered = new Decimal(0);
  for (const [key, delivered] of deliveredPerLine.entries()) {
    const cap = ordered.get(key);
    // Lines that aren't in the order are ignored for the ordered-based %; count
    // them uncapped only when the order carries no line detail at all.
    const counted = cap ? Decimal.min(delivered, cap) : ordered.size === 0 ? delivered : new Decimal(0);
    totalDelivered = totalDelivered.plus(counted);
  }

  const percentDelivered = totalOrdered.gt(0)
    ? Decimal.min(totalDelivered.div(totalOrdered).times(100), 100).toDecimalPlaces(2).toNumber()
    : 0;

  const orderTotal = new Decimal(order.total.toString());
  const percentBilled = orderTotal.gt(0)
    ? Decimal.min(invoicedTotal.div(orderTotal).times(100), 100).toDecimalPlaces(2).toNumber()
    : 0;

  return {
    percentDelivered,
    percentBilled,
    totalOrderedQty: totalOrdered.toDecimalPlaces(6).toNumber(),
    totalDeliveredQty: totalDelivered.toDecimalPlaces(6).toNumber(),
  };
}

function manifest(input: CreateFulfillmentInput, order: OrderRow, delivered: Record<string, number>) {
  if (!input.units) return null;
  if (input.status === 'PENDING' || input.status === 'CANCELLED') {
    throw new BusinessRuleError('Serialized units require a completed delivery.');
  }
  const parsed = deliveryUnits.safeParse(input.units);
  if (!parsed.success) throw new ValidationError('Check each serial, manufacturer and site.', parsed.error.flatten());
  const lines = Array.isArray(order.lineItems) ? order.lineItems.map(asRecord) : [];
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  const units = parsed.data.map(unit => {
    const key = JSON.stringify([unit.manufacturer, unit.serialNumber]);
    if (seen.has(key)) throw new BusinessRuleError('A serial number was entered twice for the same manufacturer.');
    seen.add(key);
    const matches = lines.filter((line, index) => lineKey(line, index) === unit.lineId);
    if (matches.length !== 1) throw new BusinessRuleError('Choose one unambiguous line on this order.');
    counts.set(unit.lineId, (counts.get(unit.lineId) ?? 0) + 1);
    return { ...unit, productId: matches[0].productId == null ? null : String(matches[0].productId) };
  });
  for (const [key, count] of counts) {
    if (count !== delivered[key]) throw new BusinessRuleError('Enter exactly one serial per delivered unit on a serialized line.');
  }
  // A repeated batch can arrive in a different order. Its identity excludes server timestamps.
  const acceptanceKey = createHash('sha256').update(JSON.stringify({
    units: units.map(u => JSON.stringify(u)).sort(), quantities: Object.entries(delivered).sort(),
    deliveredAt: input.deliveredAt, reference: input.reference, carrier: input.carrier,
    trackingNumber: input.trackingNumber, notes: input.notes,
  })).digest('hex');
  return { units, acceptanceKey };
}

export function createFulfillmentService(prisma: FinancePrisma, _producer: NexusProducer) {
  async function emit(ctx: EngineContext, type: string, aggregateId: string, payload: Record<string, unknown>, tx: Prisma.TransactionClient) {
    const tenantId = actor(ctx).tenantId;
    const eventPayload = {
      type,
      tenantId,
      occurredAt: ctx.now.toISOString(),
      actorId: actor(ctx).userId,
      ...payload,
    };
    await tx.outboxMessage.create({
      data: {
        topic: TOPICS.QUOTES,
        key: aggregateId,
        payload: eventPayload as Prisma.InputJsonValue,
        tenantId,
        aggregateType: 'order',
        aggregateId,
        eventType: type,
        correlationId: ctx.audit.correlationId ?? ctx.audit.requestId ?? type,
        headers: { eventType: type, source: 'finance-service', tenantId, aggregateType: 'order' } as Prisma.InputJsonValue,
        status: 'PENDING',
        retryCount: 0,
      },
    });
    // Delivery is handled by the outbox relay.
  }

  async function invoicedTotalFor(tenantId: string, orderId: string, db: Pick<Prisma.TransactionClient, 'invoice'> = prisma): Promise<Decimal> {
    const invoices = await db.invoice.findMany({
      where: { tenantId, orderId, status: { not: 'VOID' } },
      select: { total: true },
    });
    return invoices.reduce((acc, inv) => acc.plus(new Decimal(inv.total.toString())), new Decimal(0));
  }

  async function loadOrder(tenantId: string, orderId: string): Promise<OrderRow> {
    const order = await prisma.salesOrder.findFirst({ where: { id: orderId, tenantId } });
    if (!order) throw new NotFoundError('SalesOrder', orderId);
    return order as unknown as OrderRow;
  }

  /**
   * Recomputes an order's fulfillment progress and advances its status:
   *   any delivery      → FULFILLING
   *   fully delivered   → FULFILLED (stamps fulfilledAt)
   * Only orders that are already CONFIRMED/FULFILLING are advanced; DRAFT/
   * terminal orders are left untouched.
   */
  async function writeFulfillment(ctx: EngineContext, order: OrderRow,
    write: (tx: Prisma.TransactionClient, current: OrderRow) => Promise<OrderFulfillment>,
    operation: 'create' | 'update', acceptanceKey?: string, checkCoverage = true) {
    const tenantId = actor(ctx).tenantId;
    return withCreditGate(prisma, {
      tenantId, accountId: order.accountId, actorId: actor(ctx).userId, entityType: 'ORDER',
      entityId: order.id, currency: order.currency, amount: '0', retainOrder: true,
    }, async tx => {
      await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${order.id} FOR UPDATE`;
      const current = await tx.salesOrder.findFirst({ where: { tenantId, id: order.id } });
      if (!current || current.accountId !== order.accountId) throw new BusinessRuleError('Order changed. Please refresh.');
      if (acceptanceKey) {
        const prior = await tx.orderFulfillment.findFirst({ where: { tenantId, orderId: order.id, acceptanceKey }, include: { units: true } });
        if (prior) {
          const rows = await tx.orderFulfillment.findMany({ where: { tenantId, orderId: order.id } });
          return { fulfillment: prior, progress: computeProgress(current, rows, await invoicedTotalFor(tenantId, order.id, tx)) };
        }
      }
      if (!['CONFIRMED', 'FULFILLING'].includes(current.status)) {
        throw new BusinessRuleError('Only confirmed orders with remaining deliveries may be fulfilled.');
      }
      if (checkCoverage) await verifyBeforeService(tx,current);
      const fulfillment = await write(tx, current);
      const result = await reconcileOrderStatus(tx, ctx, current);
      const { progress, nextStatus } = result;
      const ids = { orderId: current.id, orderNumber: current.orderNumber, accountId: current.accountId };
      if (nextStatus !== current.status) {
        await emit(ctx, 'order.fulfillment.progressed', current.id, {
          ...ids, previousStatus: current.status, status: nextStatus,
          dealId: current.dealId, quoteId: current.quoteId, total: current.total.toString(), currency: current.currency,
          percentDelivered: progress.percentDelivered, percentBilled: progress.percentBilled,
        }, tx);
      }
      const event = { ...ids, fulfillmentId: fulfillment.id, status: fulfillment.status,
        percentDelivered: progress.percentDelivered, percentBilled: progress.percentBilled };
      if (operation === 'create') await emit(ctx, 'order.fulfillment.created', current.id, event, tx);
      else await emit(ctx, 'order.fulfillment.updated', current.id, event, tx);
      return { fulfillment, ...result };
    });
  }

  async function reconcileOrderStatus(tx: Prisma.TransactionClient, ctx: EngineContext, order: OrderRow) {
    const tenantId = actor(ctx).tenantId;
    const [fulfillments, invoiced] = await Promise.all([
      tx.orderFulfillment.findMany({ where: { tenantId, orderId: order.id } }),
      invoicedTotalFor(tenantId, order.id, tx),
    ]);
    const remaining = orderedQtyByLine(order.lineItems);
    for (const delivery of fulfillments) {
      if (['PENDING', 'CANCELLED'].includes(delivery.status)) continue;
      for (const [key, qty] of Object.entries(sanitizeDeliveredMap(delivery.deliveredQtyByLine))) {
        const left = remaining.get(key);
        if (!left || left.lt(qty)) throw new BusinessRuleError('Delivery exceeds the remaining line quantity.');
        remaining.set(key, left.minus(qty));
      }
    }
    const progress = computeProgress(order, fulfillments as unknown as FulfillmentRow[], invoiced);

    let nextStatus = order.status;
    if (order.status === 'CONFIRMED' || order.status === 'FULFILLING') {
      if (remaining.size && [...remaining.values()].every(qty => qty.eq(0))) nextStatus = 'FULFILLED';
      else if (progress.percentDelivered > 0) nextStatus = 'FULFILLING';
    }

    if (nextStatus !== order.status) {
      await tx.salesOrder.update({
        where: { id: order.id, tenantId, status: { in: ['CONFIRMED', 'FULFILLING'] } },
        data: {
          status: nextStatus as never,
          fulfilledAt: nextStatus === 'FULFILLED' ? ctx.now : undefined,
        },
      });
      if (nextStatus === 'FULFILLED') {
        await processOrderMilestones(tx, tenantId, order.id, actor(ctx).userId, 'ON_DELIVERY', ctx.now);
      }
    }
    return { progress, nextStatus };
  }

  return {
    async listFulfillments(ctx: EngineContext, orderId: string) {
      const tenantId = actor(ctx).tenantId;
      const order = await loadOrder(tenantId, orderId);
      const [fulfillments, invoiced] = await Promise.all([
        prisma.orderFulfillment.findMany({
          where: { tenantId, orderId },
          include: { units: { include: { dispatches: {
            select: { status: true, action: true, sentAt: true }, orderBy: { createdAt: 'desc' },
          } } } },
          orderBy: { createdAt: 'desc' },
        }),
        invoicedTotalFor(tenantId, orderId),
      ]);
      const progress = computeProgress(order, fulfillments as unknown as FulfillmentRow[], invoiced);
      return {
        orderId,
        orderStatus: order.status,
        ...progress,
        fulfillments,
      };
    },

    async createFulfillment(ctx: EngineContext, orderId: string, input: CreateFulfillmentInput) {
      const tenantId = actor(ctx).tenantId;
      const order = await loadOrder(tenantId, orderId);
      if (order.status === 'CANCELLED' || order.status === 'CLOSED') {
        throw new BusinessRuleError(`Cannot record a fulfillment against a ${order.status} order`);
      }
      if (order.status === 'DRAFT' || order.status === 'PENDING_APPROVAL') {
        throw new BusinessRuleError('Order must be CONFIRMED before it can be fulfilled');
      }
      const delivered = sanitizeDeliveredMap(input.deliveredQtyByLine);
      if (Object.keys(delivered).length === 0 && input.status !== 'CANCELLED') {
        throw new ValidationError('Invalid fulfillment', {
          fieldErrors: { deliveredQtyByLine: ['At least one delivered line quantity is required'] },
          formErrors: [],
        });
      }

      const batch = manifest(input, order, delivered);
      const acceptedAt = input.deliveredAt ? new Date(input.deliveredAt) : ctx.now;
      if (batch && (!Number.isFinite(acceptedAt.getTime()) || acceptedAt > ctx.now)) {
        throw new BusinessRuleError('Unit acceptance cannot be in the future.');
      }
      if (batch?.units.some(unit => unit.warrantyUntil && new Date(unit.warrantyUntil) <= acceptedAt)) {
        throw new BusinessRuleError('Warranty end must be after acceptance.');
      }
      const { fulfillment, progress } = await writeFulfillment(ctx, order, async (tx, current) => {
        if (batch && manifest(input, current, delivered)?.acceptanceKey !== batch.acceptanceKey) {
          throw new BusinessRuleError('Order lines changed. Please refresh.');
        }
        const saved = await tx.orderFulfillment.create({
          data: {
            tenantId,
            orderId,
            acceptanceKey: batch?.acceptanceKey,
            units: batch ? { create: batch.units.map(unit => ({ ...unit, acceptedAt, acceptedById: actor(ctx).userId })) } : undefined,
            status: (input.status ?? 'PARTIAL') as never,
            deliveredQtyByLine: delivered as Prisma.InputJsonValue,
            reference: input.reference ?? null,
            carrier: input.carrier ?? null,
            trackingNumber: input.trackingNumber ?? null,
            notes: input.notes ?? null,
            deliveredAt: input.deliveredAt ? new Date(input.deliveredAt) : ctx.now,
            createdById: actor(ctx).userId,
          },
          include: { units: true },
        });
        for (const unit of saved.units) {
          await enqueueAsset(tx, { tenantId, accountId: current.accountId, actorId: actor(ctx).userId,
            orderId, unitId: unit.id, action: 'ACCEPTED' });
          await emit(ctx, 'order.units.accepted', orderId, {
            orderId, fulfillmentId: saved.id, accountId: current.accountId, unitId: unit.id,
            lineId: unit.lineId, productId: unit.productId, manufacturer: unit.manufacturer,
            serialNumber: unit.serialNumber, site: unit.site, acceptedAt: acceptedAt.toISOString(),
          }, tx);
        }
        return saved;
      }, 'create', batch?.acceptanceKey, input.status !== 'CANCELLED').catch((error: unknown) => {
        if (batch && (error as { code?: string }).code === 'P2002') {
          throw new BusinessRuleError('A serial is already registered for this manufacturer.');
        }
        throw error;
      });
      return { fulfillment, ...progress };
    },

    // Retirement is custody evidence only. Credits, invoice adjustments and
    // payments continue through the existing finance approval paths.
    async retireUnit(ctx: EngineContext, orderId: string, unitId: string, input: z.infer<typeof unitRetirement>) {
      const { tenantId, userId: actorId } = actor(ctx);
      const { reason, replacementSerial } = unitRetirement.parse(input);
      return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND id=${orderId} FOR UPDATE`;
        const order = await tx.salesOrder.findFirst({ where: { tenantId, id: orderId } });
        const unit = await tx.deliveredUnit.findFirst({
          where: { tenantId, id: unitId, fulfillment: { tenantId, orderId } },
        });
        if (!unit || !order) throw new NotFoundError('DeliveredUnit', unitId);
        if (unit.retiredAt) {
          const replacement = await tx.deliveredUnit.findFirst({ where: { tenantId, replacesUnitId: unitId } });
          if (unit.retirementReason !== reason || unit.retiredById !== actorId || replacement?.serialNumber !== replacementSerial) {
            throw new BusinessRuleError('This unit has already been returned or replaced.');
          }
          return { unitId, replacementId: replacement?.id, replay: true };
        }
        if (ctx.now < unit.acceptedAt) throw new BusinessRuleError('Return must follow acceptance.');
        const previous = await tx.deskUnitDispatch.findFirst({
          where: { tenantId, unitId, action: { in: ['ACCEPTED', 'SWAPPED'] } },
        });
        await tx.deliveredUnit.update({ where: { tenantId, id: unitId },
          data: { retiredAt: ctx.now, retiredById: actorId, retirementReason: reason } });
        const replacement = replacementSerial ? await tx.deliveredUnit.create({ data: {
          tenantId, fulfillmentId: unit.fulfillmentId, lineId: unit.lineId, productId: unit.productId,
          manufacturer: unit.manufacturer, serialNumber: replacementSerial, site: unit.site, acceptedAt: ctx.now,
          acceptedById: actorId, replacesUnitId: unitId, warrantyUntil: unit.warrantyUntil,
          maintenanceIntervalDays: unit.maintenanceIntervalDays,
        } }) : null;
        await enqueueAsset(tx, { tenantId, accountId: order.accountId, actorId, orderId,
          unitId: replacement?.id ?? unitId, action: replacement ? 'SWAPPED' : 'RETURNED' }, previous);
        return { unitId, replacementId: replacement?.id, replay: false };
      }).catch((error: unknown) => {
        if ((error as { code?: string }).code === 'P2002') throw new BusinessRuleError('Replacement serial already registered.');
        throw error;
      });
    },

    async updateFulfillment(ctx: EngineContext, fulfillmentId: string, input: UpdateFulfillmentInput) {
      const tenantId = actor(ctx).tenantId;
      const existing = await prisma.orderFulfillment.findFirst({ where: { id: fulfillmentId, tenantId } });
      if (!existing) throw new NotFoundError('OrderFulfillment', fulfillmentId);

      const update: Prisma.OrderFulfillmentUpdateInput = {};
      if (input.deliveredQtyByLine !== undefined) {
        update.deliveredQtyByLine = sanitizeDeliveredMap(input.deliveredQtyByLine) as Prisma.InputJsonValue;
      }
      if (input.status !== undefined) update.status = input.status as never;
      if (input.deliveredAt !== undefined) {
        update.deliveredAt = input.deliveredAt ? new Date(input.deliveredAt) : null;
      }
      if (input.reference !== undefined) update.reference = input.reference;
      if (input.carrier !== undefined) update.carrier = input.carrier;
      if (input.trackingNumber !== undefined) update.trackingNumber = input.trackingNumber;
      if (input.notes !== undefined) update.notes = input.notes;

      const order = await loadOrder(tenantId, existing.orderId);
      if (existing.acceptanceKey && (input.deliveredQtyByLine || input.status || input.deliveredAt !== undefined)) {
        throw new BusinessRuleError('Accepted serialized quantities, status and dates cannot be rewritten.');
      }
      const { fulfillment, progress } = await writeFulfillment(ctx, order, tx =>
        tx.orderFulfillment.update({ where: { id: existing.id, tenantId }, data: update }), 'update', undefined,
        input.status !== 'CANCELLED' && (input.status !== undefined || input.deliveredQtyByLine !== undefined || input.deliveredAt !== undefined));
      return { fulfillment, ...progress };
    },
  };
}

export type FulfillmentService = ReturnType<typeof createFulfillmentService>;
