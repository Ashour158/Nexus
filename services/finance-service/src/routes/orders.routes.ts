import { deskCase, deskKey, deskSource, verifyDeskCase, approveServiceBilling, serviceTicket, verifyServiceTicket } from '../services/service-estimates.js';
import { commercialScope, guardOrderRecord, orderOwners, requireCancellationGrant } from '../lib/order-access.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import type { EngineContext } from '@nexus/domain-core';
import { checkPermission, PERMISSIONS, requirePermission, ForbiddenError, ValidationError } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { FinancePrisma } from '../prisma.js';
import { createQuotesService } from '../services/quotes.service.js';
import { createDiscountRequestsService } from '../services/discount-requests.service.js';
import { CpqPricingEngine } from '../cpq/pricing-engine.js';
import { checkDiscountApproval } from '../lib/discount-approval.js';
import { createCommercialRecordsUseCase } from '../use-cases/commercial-records.use-case.js';
import { createFulfillmentService, deliveryUnits, unitRetirement } from '../services/fulfillment.service.js';

const OrderListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  accountId: z.string().optional(),
  contactId: z.string().optional(),
  dealId: z.string().optional(),
  quoteId: z.string().optional(),
  status: z.enum(['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'FULFILLING', 'FULFILLED', 'CANCELLED', 'CLOSED']).optional(),
  fulfillmentStatus: z.enum(['PENDING', 'PARTIAL', 'FULFILLED', 'CANCELLED']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const DeliveredQtySchema = z.record(z.string(), z.coerce.number().positive());

const CreateFulfillmentSchema = z.object({
  units: deliveryUnits.optional(),
  deliveredQtyByLine: DeliveredQtySchema.default({}),
  status: z.enum(['PENDING', 'PARTIAL', 'FULFILLED', 'CANCELLED']).optional(),
  deliveredAt: z.string().datetime().optional(),
  reference: z.string().optional(),
  carrier: z.string().optional(),
  trackingNumber: z.string().optional(),
  notes: z.string().optional(),
});

const UpdateFulfillmentSchema = z
  .object({
    units: z.never().optional(),
    deliveredQtyByLine: DeliveredQtySchema.optional(),
    status: z.enum(['PENDING', 'PARTIAL', 'FULFILLED', 'CANCELLED']).optional(),
    deliveredAt: z.string().datetime().nullable().optional(),
    reference: z.string().optional(),
    carrier: z.string().optional(),
    trackingNumber: z.string().optional(),
    notes: z.string().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });

const UpdateOrderSchema = z
  .object({
    name: z.string().min(1).optional(),
    status: z.enum(['PENDING_APPROVAL', 'CONFIRMED', 'CLOSED']).optional(),
    expectedFulfillmentAt: z.string().datetime().nullable().optional(),
    lineItems: z.array(z.record(z.string(), z.unknown())).optional(),
    subtotal: z.number().nonnegative().optional(),
    taxAmount: z.number().nonnegative().optional(),
    discountAmount: z.number().nonnegative().optional(),
    total: z.number().nonnegative().optional(),
    customFields: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });

const CancelOrderSchema = z.object({
  remainderOnly: z.boolean().default(false),
  reason: z.string().min(1),
});

const CreateOrderSchema = z.object({
  accountId: z.string().min(1),
  contactId: z.string().optional(),
  dealId: z.string().optional(),
  quoteId: z.string().optional(),
  sourceType: z.literal('MANUAL').default('MANUAL'),
  ownerId: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'FULFILLING', 'FULFILLED', 'CANCELLED', 'CLOSED']).default('DRAFT'),
  currency: z.string().min(3).max(3).default('USD'),
  subtotal: z.number().nonnegative().default(0),
  taxAmount: z.number().nonnegative().default(0),
  discountAmount: z.number().nonnegative().default(0),
  total: z.number().nonnegative().default(0),
  orderedAt: z.string().datetime().optional(),
  expectedFulfillmentAt: z.string().datetime().optional(),
  lineItems: z.array(z.record(z.string(), z.unknown())).default([]),
  customFields: z.record(z.string(), z.unknown()).default({}),
});

export async function registerOrdersRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma,
  producer: NexusProducer
): Promise<void> {
  const commercial = createCommercialRecordsUseCase({
    prisma,
    producer,
    quotes: createQuotesService(prisma, producer),
    discountRequests: createDiscountRequestsService(prisma, producer),
    pricingEngine: new CpqPricingEngine(prisma),
    checkDiscountApproval,
  });
  const fulfillment = createFulfillmentService(prisma, producer);

  function engineContextFromJwt(requestId: string, jwt: JwtPayload): EngineContext {
    return {
      audit: {
        actor: {
          userId: jwt.sub,
          tenantId: jwt.tenantId,
          email: jwt.email,
          roles: jwt.roles ?? [],
          permissions: jwt.permissions ?? [],
        },
        requestId,
        source: 'api',
      },
      now: new Date(),
    };
  }

  await app.register(
    async (r) => {
      r.get(
        '/orders',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) },
        async (request, reply) => {
          const parsed = OrderListQuerySchema.safeParse(request.query);
          if (!parsed.success) throw new ValidationError('Invalid query', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const { owners, hierarchyUnavailable } = await commercialScope(jwt, PERMISSIONS.QUOTES.READ);
          const result = await commercial.listOrders(engineContextFromJwt(request.id, jwt), parsed.data, owners);
          if (hierarchyUnavailable) return reply.send({ success: true, data: { ...result, hierarchyUnavailable } });
          return reply.send({ success: true, data: result });
        }
      );

      r.get('/service-estimates/by-desk/:caseId', {
        preHandler: [requirePermission(PERMISSIONS.QUOTES.READ), requirePermission(PERMISSIONS.TICKETS.READ)],
      }, async (request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        const { caseId } = deskCase.pick({ caseId: true }).parse(request.params);
        const { accountId, contactId } = z.object({
          accountId: z.string().min(1).max(128), contactId: deskCase.shape.contactId,
        }).strict().parse(request.query);
        const jwt = request.user as JwtPayload;
        const current = await verifyDeskCase(accountId, { caseId, contactId }, request.headers.authorization);
        const estimate = await prisma.serviceEstimate.findFirst({
          where: { tenantId: jwt.tenantId, ticketId: deskKey(current.source) },
        });
        if (!estimate) return { success: true, data: { ...current, linked: false } };
        const saved = deskSource.parse(estimate.deskSource);
        if (estimate.accountId !== accountId || saved.contactId !== contactId || saved.caseId !== caseId ||
            saved.deskTenantId !== current.source.deskTenantId || saved.pairId !== current.source.pairId ||
            saved.epoch !== current.source.epoch) throw new ForbiddenError();
        await guardOrderRecord(prisma, jwt, estimate.quoteId, PERMISSIONS.QUOTES.READ, 'quote');
        return { success: true, data: { ...current, linked: true, quoteId: estimate.quoteId } };
      });

      r.get('/service-estimates/by-ticket/:ticketId', {
        preHandler: [requirePermission(PERMISSIONS.QUOTES.READ), requirePermission(PERMISSIONS.TICKETS.READ)],
      }, async (request, reply) => {
        const { ticketId } = z.object({ ticketId: serviceTicket }).parse(request.params);
        const jwt = request.user as JwtPayload;
        const tenantId = jwt.tenantId;
        const row = await prisma.serviceEstimate.findFirst({ where: { tenantId, ticketId } });
        if (!row) return reply.send({ success: true, data: { linked: false } });
        await verifyServiceTicket(tenantId, ticketId, row.accountId, request.headers.authorization);
        await guardOrderRecord(prisma, jwt, row.quoteId, PERMISSIONS.QUOTES.READ, 'quote');
        const quote = await prisma.quote.findFirstOrThrow({ where: { tenantId, id: row.quoteId },
          select: { id: true, quoteNumber: true, status: true, currency: true, total: true } });
        const order = await prisma.salesOrder.findFirst({ where: { tenantId, quoteId: quote.id, status: { not: 'CANCELLED' } },
          select: { id: true, orderNumber: true, status: true } });
        if (order) await guardOrderRecord(prisma, jwt, order.id, PERMISSIONS.QUOTES.READ);
        const invoice = order && checkPermission(jwt.permissions ?? [], PERMISSIONS.INVOICES.READ)
          ? await prisma.invoice.findFirst({ where: { tenantId, orderId: order.id, status: { not: 'VOID' } },
            select: { id: true, invoiceNumber: true, status: true, total: true, paidAmount: true, creditedAmount: true } }) : null;
        return reply.header('Cache-Control', 'private, no-store').send({
          success: true, data: { linked: true, quote, order, approvedAt: row.approvedAt, invoice },
        });
      });

      r.post('/orders/:id/service-approval', {
        preHandler: [requirePermission(PERMISSIONS.QUOTES.APPROVE), requirePermission(PERMISSIONS.TICKETS.READ)],
      }, async (request, reply) => {
        const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
        const { updatedAt } = z.object({ updatedAt: z.string().datetime() }).strict().parse(request.body);
        const jwt = request.user as JwtPayload;
        await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.APPROVE);
        const data = await approveServiceBilling(prisma, jwt.tenantId, id, jwt.sub, request.headers.authorization, updatedAt);
        return reply.send({ success: true, data });
      });

      r.get(
        '/orders/:id',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
          const jwt = request.user as JwtPayload;
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.READ);
          const order = await commercial.getOrder(engineContextFromJwt(request.id, jwt), id);
          const estimate = order.quoteId && await prisma.serviceEstimate.findFirst({
            where: { tenantId: jwt.tenantId, quoteId: order.quoteId },
          });
          const maySeeTicket = checkPermission(jwt.permissions ?? [], PERMISSIONS.TICKETS.READ);
          const source = estimate && estimate.deskSource && maySeeTicket ? deskSource.parse(estimate.deskSource) : null;
          // A disconnected Desk must never prevent finance from reading its own order.
          const caseView = source && estimate ? await verifyDeskCase(estimate.accountId, source, request.headers.authorization, source)
            .catch(() => null) : null;
          const serviceEstimate = estimate ? { approvedAt: estimate.approvedAt,
            canRelease: estimate.requestedById !== jwt.sub && order.ownerId !== jwt.sub &&
              (!estimate.deskSource || Boolean(caseView?.resolvedAt && ['RESOLVED', 'CLOSED'].includes(caseView.status))),
            ...(maySeeTicket && (estimate.deskSource
              ? { deskCase: caseView ? { number: caseView.number, status: caseView.status } : null }
              : { ticketId: estimate.ticketId })) } : null;
          if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.INVOICES.READ)) {
            return reply.send({success:true,data:{...order,serviceEstimate}});
          }
          const invoice = await prisma.invoice.findFirst({
            where:{tenantId:jwt.tenantId,orderId:id,status:{not:'VOID'},paymentMilestoneId:null},
            select:{id:true,invoiceNumber:true},
          });
          const serviceAdvances = estimate && !invoice && checkPermission(jwt.permissions ?? [],PERMISSIONS.INVOICES.UPDATE)
            ? await prisma.serviceAdvance.findMany({where:{tenantId:jwt.tenantId,orderId:id,invoiceId:null},
              orderBy:{createdAt:'asc'},select:{refundRecordedBy:true,refundAt:true,refundReference:true,refundReason:true,id:true,reference:true,currency:true,amount:true,status:true,receivedAt:true,recordedBy:true}}) : undefined;
          return reply.send({ success: true, data:{...order,invoice,serviceEstimate,serviceAdvances} });
        }
      );

      r.post(
        '/orders',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.CREATE) },
        async (request, reply) => {
          const parsed = CreateOrderSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const owners = await orderOwners(jwt, PERMISSIONS.QUOTES.CREATE);
          if (owners && !owners.includes(parsed.data.ownerId)) throw new ForbiddenError();
          if (parsed.data.quoteId !== undefined) await guardOrderRecord(prisma, jwt, parsed.data.quoteId, PERMISSIONS.QUOTES.CREATE, 'quote');
          const order = await commercial.createOrder(engineContextFromJwt(request.id, jwt), parsed.data);
          return reply.code(201).send({ success: true, data: order });
        }
      );

      r.patch(
        '/orders/:id',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.UPDATE) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
          const parsed = UpdateOrderSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.UPDATE);
          const order = await commercial.updateOrder(engineContextFromJwt(request.id, jwt), id, parsed.data);
          return reply.send({ success: true, data: order });
        }
      );

      r.post(
        '/orders/:id/cancel',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.UPDATE) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
          const parsed = CancelOrderSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          requireCancellationGrant(jwt);
          await guardOrderRecord(prisma, jwt, id, [PERMISSIONS.QUOTES.UPDATE, PERMISSIONS.QUOTES.APPROVE]);
          const order = await commercial.cancelOrder(engineContextFromJwt(request.id, jwt), id, parsed.data.reason, parsed.data.remainderOnly);
          return reply.send({ success: true, data: order });
        }
      );

      r.post(
        '/quotes/:id/convert-order',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.UPDATE) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
          const jwt = request.user as JwtPayload;
          const idempotencyKey = z.string().trim().min(1).max(255).optional().parse(request.headers['idempotency-key']);
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.UPDATE, 'quote');
          const order = await commercial.convertQuoteToOrder(engineContextFromJwt(request.id, jwt), id, { idempotencyKey });
          return reply.code(201).send({ success: true, data: order });
        }
      );

      // ─── B1: fulfillment / delivery status ──────────────────────────────
      r.get(
        '/orders/:id/fulfillments',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
          const jwt = request.user as JwtPayload;
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.READ);
          const result = await fulfillment.listFulfillments(engineContextFromJwt(request.id, jwt), id);
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/orders/:id/fulfillments',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.UPDATE) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
          const parsed = CreateFulfillmentSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.UPDATE);
          if (parsed.data.units?.some(unit => unit.warrantyUntil || unit.maintenanceIntervalDays)) {
            requireCancellationGrant(jwt);
            await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.APPROVE);
          }
          const result = await fulfillment.createFulfillment(engineContextFromJwt(request.id, jwt), id, parsed.data);
          return reply.code(201).send({ success: true, data: result });
        }
      );

      r.post(
        '/orders/:id/units/:unitId/return',
        { preHandler: [requirePermission(PERMISSIONS.QUOTES.UPDATE), requirePermission(PERMISSIONS.QUOTES.APPROVE)] },
        async (request, reply) => {
          const { id, unitId } = z.object({ id: z.string().min(1), unitId: z.string().cuid() }).parse(request.params);
          const jwt = request.user as JwtPayload;
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.UPDATE);
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.APPROVE);
          const result = await fulfillment.retireUnit(engineContextFromJwt(request.id, jwt), id, unitId, unitRetirement.parse(request.body));
          return reply.send({ success: true, data: result });
        }
      );

      r.patch(
        '/fulfillments/:id',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.UPDATE) },
        async (request, reply) => {
          const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
          const parsed = UpdateFulfillmentSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.QUOTES.UPDATE, 'fulfillment');
          const result = await fulfillment.updateFulfillment(engineContextFromJwt(request.id, jwt), id, parsed.data);
          return reply.send({ success: true, data: result });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
