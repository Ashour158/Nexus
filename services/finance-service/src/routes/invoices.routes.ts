import { advanceInput, decisionInput, serviceInvoice } from '../services/service-advances.js';
import { deliverInvoice, deliveryConfig, deliveryView } from '../services/invoice-delivery.js';
import { recordedIssuer, resolveIssuer, validZone } from '../lib/issuer.js';
import { invoiceLabels } from '../services/commercial-labels.js';
import { providerEnabled } from '../lib/external-providers.js';
import { verifyServiceClearance } from '../services/service-estimates.js';
import { serviceMargin } from '../services/service-margin.js';
import { guardOrderRecord, orderOwners } from '../lib/order-access.js';
import type { FastifyInstance } from 'fastify';
import { Decimal } from 'decimal.js';
import { creditCommand } from '../services/invoice-credits.js';
import { balances } from '../services/withholding.service.js';
import { roundMoney as round } from '../lib/money.js';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  checkPermission,
  currentInternalServiceToken,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import {
  CreateInvoiceSchema,
  IdParamSchema,
  InvoiceListQuerySchema,
  RecordPaymentSchema,
  UpdateInvoiceSchema,
} from '@nexus/validation';
import type { FinancePrisma } from '../prisma.js';
import { createInvoicesService } from '../services/invoices.service.js';
import { buildInvoiceHTML, generatePDF } from '../lib/pdf-generator.js';

export async function registerInvoicesRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma,
  producer: NexusProducer
): Promise<void> {
  const enabledProviders = () => ['MOYASAR', 'TAP', 'ZATCA_SA_V2', 'ETA_EG_V1', 'FTA_AE_PEPPOL'].filter(provider =>
    providerEnabled(provider) && (!['MOYASAR', 'TAP'].includes(provider) || Boolean(process.env[provider + '_SECRET_KEY']?.trim()))
  );
  const invoices = createInvoicesService(prisma, producer);

  await app.register(
    async (r) => {
      r.get(
        '/invoices',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
        async (request, reply) => {
          const parsed = InvoiceListQuerySchema.safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const q = parsed.data;
          const result = await invoices.listInvoices(
            jwt.tenantId,
            {
              accountId: q.accountId,
              status: q.status,
              fromDate: q.fromDate,
              toDate: q.toDate,
              search: q.search,
            },
            { page: q.page, limit: q.limit, sortBy: q.sortBy, sortDir: q.sortDir }
          );
          const data = await invoiceLabels(prisma, jwt.tenantId, result.data);
          return reply.send({ success: true, data: { ...result, data:data.map(row=>({...row,customerDelivery:deliveryView(row.customerDelivery)})) } });
        }
      );

      r.post(
        '/invoices',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.CREATE) },
        async (request, reply) => {
          const parsed = CreateInvoiceSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const invoice = await invoices.createInvoice(jwt.tenantId, parsed.data, jwt.sub);
          return reply.code(201).send({ success: true, data: { ...invoice, customerDelivery:deliveryView(invoice.customerDelivery), ...balances(invoice), enabledProviders: enabledProviders() } });
        }
      );

      // BL-02: create an invoice FROM a confirmed order. Totals/tax/currency are
      // derived server-side from the SalesOrder; the body only carries optional
      // invoicing metadata (due date / notes) — never money.
      r.post(
        '/orders/:id/invoice',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.CREATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = z
            .object({
              dueDate: z.string().datetime().optional(),
              notes: z.string().max(2000).optional(),
            })
            .safeParse(request.body ?? {});
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          await guardOrderRecord(prisma, jwt, id, PERMISSIONS.INVOICES.CREATE);
          let created = false;
          const invoice = await invoices.createInvoiceFromOrder(
            jwt.tenantId,
            id,
            parsed.data,
            jwt.sub,
            () => {created = true;}
          );
          return reply.code(created ? 201 : 200).send({success:true,data:{...invoice,customerDelivery:deliveryView(invoice.customerDelivery),...balances(invoice),reused:!created,enabledProviders:enabledProviders()}});
        }
      );

      r.get(
        '/invoices/:id',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const invoice = await invoices.getInvoiceById(jwt.tenantId, id);
          if (!invoice) {
            return reply.code(404).send({
              success: false,
              error: { code: 'NOT_FOUND', message: 'Invoice not found' },
            });
          }
          const [detail] = await invoiceLabels(prisma, jwt.tenantId, [invoice]);
          // A draft can predate a coverage revocation. Re-read the source
          // for display only. Sending repeats the check under the invoice lock.
          let serviceBillingHold: 'REVIEW' | 'UNAVAILABLE' | undefined;
          if (invoice.status === 'DRAFT' && invoice.quoteId) {
            const release = await prisma.serviceEstimate.findFirst({
              where: { tenantId: jwt.tenantId, quoteId: invoice.quoteId },
            });
            if (release?.deskSource) {
              if (!invoice.orderId || release.orderId !== invoice.orderId || release.accountId !== invoice.accountId ||
                  !release.approvedAt) serviceBillingHold = 'REVIEW';
              else {
                try { await verifyServiceClearance(release); }
                catch (error) {
                  serviceBillingHold = (error as { statusCode?: number }).statusCode === 503 ? 'UNAVAILABLE' : 'REVIEW';
                }
              }
            }
          }
          const serviceAdvances = checkPermission(jwt.permissions ?? [], PERMISSIONS.INVOICES.UPDATE) &&
            await serviceInvoice(prisma,invoice) ? await prisma.serviceAdvance.findMany({
              where:{tenantId:jwt.tenantId,invoiceId:id}, orderBy:{createdAt:'asc'},
              select:{refundRecordedBy:true,refundAt:true,refundReference:true,refundReason:true,id:true,reference:true,currency:true,amount:true,status:true,receivedAt:true,recordedBy:true},
            }) : undefined;
          let contribution: ReturnType<typeof serviceMargin> | undefined;
          if (invoice.sentAt && invoice.status !== 'VOID' && invoice.orderId && invoice.quoteId &&
              checkPermission(jwt.permissions ?? [], PERMISSIONS.QUOTES.READ) &&
              checkPermission(jwt.permissions ?? [], PERMISSIONS.QUOTES.APPROVE)) {
            const tenantId = jwt.tenantId;
            const owners = await orderOwners(jwt, PERMISSIONS.QUOTES.APPROVE);
            const evidence = await prisma.serviceEstimate.findFirst({
              where: { tenantId, accountId: invoice.accountId, orderId: invoice.orderId, quoteId: invoice.quoteId,
                approvedAt: { not: null }, ...(owners && { quote: { ownerId: { in: owners } } }) },
              select: { costSnapshot: true },
            });
            if (evidence) {
              const corrections = await prisma.invoiceCredit.findMany({
                where: { tenantId, invoiceId: id, currency: invoice.currency },
                select: { netAmount: true, taxAmount: true },
              });
              contribution = serviceMargin(invoice, evidence.costSnapshot, corrections);
            }
          }
          // A broker acknowledgement proves publication only. Never infer an
          // email, portal delivery or buyer receipt from the SENT lifecycle state.
          const event = invoice.sentAt ? await prisma.outboxMessage.findFirst({
            where: { tenantId:jwt.tenantId, aggregateId:id, correlationId:'invoice.sent:' + id },
            select: { status:true }, orderBy: { createdAt:'desc' },
          }) : null;
          const issueEvent = event?.status === 'SENT' ? 'PUBLISHED' :
            event?.status === 'FAILED' ? 'FAILED' :
            event?.status === 'PENDING' || event?.status === 'PROCESSING' ? 'QUEUED' : 'UNKNOWN';
          return reply.send({ success: true, data: { ...detail, serviceBillingHold, serviceAdvances, serviceContribution: contribution, customerDelivery:deliveryView(invoice.customerDelivery), ...balances(invoice), issueEvent, deliveryConfigured: !!deliveryConfig(), enabledProviders: enabledProviders() } });
        }
      );

      r.get(
        '/invoices/:id/pdf',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const invoice = await prisma.invoice.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!invoice) {
            return reply.code(404).send({
              success: false,
              error: { code: 'NOT_FOUND', message: 'Invoice not found' },
            });
          }

          const lineItemsRaw = Array.isArray(invoice.lineItems)
            ? (invoice.lineItems as unknown[])
            : [];
          const roundMoney = (value: Decimal) => round(value, invoice.currency);
          const lineItems = lineItemsRaw.map((item) => {
            const it = item as Record<string, unknown>;
            const qty = new Decimal(String(it.quantity ?? it.qty ?? 1));
            const list = new Decimal(String(it.listPrice ?? it.unitPrice ?? 0));
            const gross = roundMoney(qty.times(list));
            const discount = it.listPrice != null
              ? roundMoney(list.minus(String(it.unitPrice)).times(qty))
              : roundMoney(gross.times(String(it.discountPercent ?? 0)).div(100));
            const net = gross.minus(discount);
            const rate = new Decimal(String(it.taxRate ?? it.taxPercent ?? 0));
            return {
              description: String(it.productName ?? it.description ?? it.name ?? 'Line item'),
              qty: qty.toString(), unitPrice: list.toString(), discount: discount.toString(), total: net.toString(),
              taxRate: rate.toNumber(), taxAmount: String(it.taxAmount ?? roundMoney(net.times(rate).div(100))),
            };
          });

          const cf = (invoice.customFields ?? {}) as Record<string, unknown>;
          const seller = invoice.status === 'DRAFT' && !invoice.issuedAt
            ? await resolveIssuer(prisma, jwt.tenantId, cf)
            : recordedIssuer(invoice.issuerSnapshot);
          const buyer = cf.buyer as { name?: string; trn?: string } | undefined;
          let customerName = typeof buyer?.name === 'string' ? buyer.name.trim() : '';
          if (!customerName) {
            const crm = process.env.CRM_SERVICE_URL ?? 'http://localhost:3001';
            const response = await fetch(crm + '/api/v1/internal/accounts/' + encodeURIComponent(invoice.accountId), {
              headers: { 'x-service-token': currentInternalServiceToken(), 'x-tenant-id': jwt.tenantId },
              signal: AbortSignal.timeout(3000),
            }).catch(() => null);
            const account = response?.ok ? await response.json().catch(() => null) as
              { data?: { id?: string; name?: string } } | null : null;
            if (account?.data?.id === invoice.accountId && typeof account.data.name === 'string') {
              customerName = account.data.name;
            }
          }
          const french = (cf.frenchInvoice as
            | {
                siret?: string;
                apeCode?: string;
                capitalSocial?: string;
                rcs?: string;
                legalForm?: string;
                vatNumber?: string;
                paymentTermsText?: string;
                latePaymentPenalty?: string;
              }
            | undefined) ?? {};

          const html = buildInvoiceHTML({
            invoiceNumber: invoice.invoiceNumber,
            issueDate: invoice.issuedAt?.toLocaleDateString('en-GB', { timeZone: seller.timeZone }) ?? '',
            dueDate: invoice.dueDate
              ? invoice.dueDate.toLocaleDateString('en-GB')
              : 'Upon receipt',
            currency: invoice.currency,
            status: invoice.status,
            creditedAmount: invoice.creditedAmount?.toString(),
            paidAmount: invoice.paidAmount?.toString(),
            ...balances(invoice),
            discountAmount: String(invoice.discountAmount),
            vendor: {
              name: seller?.legalName ?? 'Issuer not configured',
              trn: seller.taxRegistrationNo ?? undefined,
              address: '',
            },
            buyer: {
              name: customerName || 'Buyer unavailable',
              trn: buyer?.trn,
              address: '',
            },
            lineItems,
            subtotal: String(invoice.subtotal),
            taxBreakdown: [],
            totalTax: String(invoice.taxAmount),
            grandTotal: String(invoice.total),
            notes: invoice.notes ?? undefined,
            paymentTerms: undefined,
            siret: french.siret,
            apeCode: french.apeCode,
            capitalSocial: french.capitalSocial,
            rcs: french.rcs,
            legalForm: french.legalForm,
            vatNumber: french.vatNumber,
            paymentTermsText: french.paymentTermsText,
            latePaymentPenalty: french.latePaymentPenalty,
          });

          const pdf = await generatePDF(html);
          reply.header('Content-Type', 'application/pdf');
          reply.header('Content-Disposition', `attachment; filename="${invoice.invoiceNumber}.pdf"`);
          return reply.send(pdf);
        }
      );

      r.patch(
        '/invoices/:id',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = UpdateInvoiceSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          if (parsed.data.status === 'VOID') {
            await requirePermission(PERMISSIONS.INVOICES.VOID)(request, reply);
            if (reply.sent) return;
          }
          const invoice = await invoices.updateInvoice(
            jwt.tenantId,
            id,
            parsed.data
          );
          return reply.send({ success: true, data: { ...invoice, customerDelivery:deliveryView(invoice.customerDelivery), ...balances(invoice), enabledProviders: enabledProviders() } });
        }
      );

      r.post('/orders/:id/service-advances', { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { tenantId, sub } = request.user as JwtPayload;
          const { id } = IdParamSchema.parse(request.params);
          await guardOrderRecord(prisma,request.user as JwtPayload,id,PERMISSIONS.QUOTES.READ);
          const command = advanceInput.safeParse(request.body);
          if (!command.success) throw new ValidationError('Check bank receipt details',command.error.flatten());
          const data = await invoices.orderAdvance(tenantId,id,sub,command.data);
          return reply.code(data.replayed ? 200 : 201).send({ success:true, data });
        });
      r.post('/orders/:id/service-advances/:advanceId/decision', { preHandler: requirePermission(PERMISSIONS.INVOICES.VOID) },
        async (request, reply) => {
          const { tenantId, sub } = request.user as JwtPayload;
          const { id, advanceId } = z.object({id:z.string().cuid(),advanceId:z.string().cuid()}).parse(request.params);
          await guardOrderRecord(prisma,request.user as JwtPayload,id,PERMISSIONS.QUOTES.READ);
          const command = decisionInput.safeParse(request.body);
          if (!command.success) throw new ValidationError('Check deposit decision',command.error.flatten());
          return reply.send({ success:true, data:await invoices.orderDecision(tenantId,id,sub,advanceId,command.data) });
        });

      r.post('/invoices/:id/service-advances', { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { tenantId, sub } = request.user as JwtPayload;
          const { id } = IdParamSchema.parse(request.params);
          const command = advanceInput.safeParse(request.body);
          if (!command.success) throw new ValidationError('Check bank receipt details',command.error.flatten());
          const data = await invoices.recordAdvance(tenantId,id,sub,command.data);
          return reply.code(data.replayed ? 200 : 201).send({ success:true, data });
        });
      r.post('/invoices/:id/service-advances/:advanceId/decision', { preHandler: requirePermission(PERMISSIONS.INVOICES.VOID) },
        async (request, reply) => {
          const { tenantId, sub } = request.user as JwtPayload;
          const { id, advanceId } = z.object({id:z.string().cuid(),advanceId:z.string().cuid()}).parse(request.params);
          const command = decisionInput.safeParse(request.body);
          if (!command.success) throw new ValidationError('Check deposit decision',command.error.flatten());
          return reply.send({ success:true, data:await invoices.decideAdvance(tenantId,id,sub,advanceId,command.data) });
        });

      r.get('/invoices/:id/credits', { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const { tenantId } = request.user as JwtPayload;
          const data = await prisma.invoiceCredit.findMany({
            where: { tenantId, invoiceId: id }, orderBy: { createdAt: 'desc' },
          });
          return reply.send({ success: true, data });
        });

      r.post('/invoices/:id/credits', { preHandler: requirePermission(PERMISSIONS.INVOICES.VOID) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const { tenantId, sub } = request.user as JwtPayload;
          const command = creditCommand.safeParse(request.body);
          if (!command.success) throw new ValidationError('Invalid correction', command.error.flatten());
          const data = await invoices.postCredit(tenantId, id, sub, command.data);
          return reply.code(data.replayed ? 200 : 201).send({ success: true, data });
        });

      r.post('/invoices/:id/delivery', { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          z.object({confirm:z.literal(true)}).strict().parse(request.body);
          const adapter = deliveryConfig();
          if (!adapter) return reply.code(503).send({success:false,error:{message:'Invoice delivery is not configured.'}});
          const data = await deliverInvoice(prisma,adapter,jwt.tenantId,id,jwt.sub);
          if (!data) return reply.code(409).send({success:false,error:{message:'Check the invoice and its delivery status before retrying.'}});
          return reply.send({success:true,data:deliveryView(data)});
        });

      r.post(
        '/invoices/:id/send',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const { timeZone } = z.object({ timeZone: z.string().max(80).refine(validZone).optional() }).parse(request.body ?? {});
          const invoice = await invoices.sendInvoice(jwt.tenantId, id, jwt.sub, timeZone);
          return reply.send({ success: true, data: { ...invoice, customerDelivery:deliveryView(invoice.customerDelivery), ...balances(invoice), enabledProviders: enabledProviders() } });
        }
      );

      r.post(
        '/invoices/:id/mark-paid',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const invoice = await invoices.markPaid(jwt.tenantId, id, jwt.sub);
          return reply.send({ success: true, data: { ...invoice, customerDelivery:deliveryView(invoice.customerDelivery), ...balances(invoice), enabledProviders: enabledProviders() } });
        }
      );

      r.post(
        '/invoices/:id/void',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.VOID) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const invoice = await invoices.voidInvoice(jwt.tenantId, id);
          return reply.send({ success: true, data: { ...invoice, customerDelivery:deliveryView(invoice.customerDelivery), ...balances(invoice), enabledProviders: enabledProviders() } });
        }
      );

      r.post(
        '/invoices/:id/payments',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = RecordPaymentSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const payment = await invoices.recordPayment(
            jwt.tenantId,
            id,
            parsed.data
          );
          return reply.code(payment.replayed ? 200 : 201).send({ success: true, data: payment });
        }
      );

      r.get(
        '/invoices/:id/payments',
        { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const payments = await invoices.listPayments(jwt.tenantId, id);
          return reply.send({ success: true, data: payments });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
