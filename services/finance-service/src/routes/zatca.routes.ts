import { usageGuard } from '@nexus/service-utils';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { allocateLegalEntitySequence } from '../lib/document-sequence.js';
import {
  getTaxComplianceAdapter,
  type CanonicalTaxInvoice,
  type ComplianceAddress,
  type TaxComplianceDriverType,
} from '../lib/tax-compliance/index.js';

const SubmitComplianceBodySchema = z
  .object({
    legalEntityId: z.string().min(1).optional(),
    driver: z.enum(['NONE', 'ZATCA_SA_V2', 'ETA_EG_V1', 'FTA_AE_PEPPOL']).optional(),
    invoiceType: z.enum(['STANDARD', 'SIMPLIFIED', 'CREDIT_NOTE', 'DEBIT_NOTE']).optional(),
  })
  .optional();

function parseLineItemsFromInvoiceJson(lineItems: unknown): CanonicalTaxInvoice['lineItems'] {
  const arr = Array.isArray(lineItems) ? lineItems : [];
  return arr.map((row) => {
    const it = row as Record<string, unknown>;
    const qty = Number(it.quantity ?? it.qty ?? 1);
    const unitPrice = Number(it.unitPrice ?? 0);
    const lineTotal = Number(it.total ?? it.lineTotal ?? qty * unitPrice);
    const vatAmount = Number(it.vatAmount ?? it.taxAmount ?? 0);
    const vatRate = Number(it.vatRate ?? it.taxPercent ?? 0.15);
    const whtRate = it.whtRate !== undefined ? Number(it.whtRate) : undefined;
    const whtAmount = it.whtAmount !== undefined ? Number(it.whtAmount) : undefined;
    return {
      description: String(it.description ?? it.productName ?? 'Line item'),
      sku: typeof it.sku === 'string' ? it.sku : undefined,
      itemCode: typeof it.itemCode === 'string' ? it.itemCode : undefined,
      itemCodeType: it.itemCodeType === 'GS1' || it.itemCodeType === 'EGS' ? it.itemCodeType : undefined,
      unitCode: typeof it.unitCode === 'string' ? it.unitCode : undefined,
      quantity: qty,
      unitPrice,
      discountAmount: it.discountAmount !== undefined ? Number(it.discountAmount) : undefined,
      vatRate,
      vatAmount,
      whtRate,
      whtAmount,
      lineTotal,
    };
  });
}

async function resolveLegalEntityForInvoice(
  prisma: FinancePrisma,
  tenantId: string,
  explicitEntityId?: string
) {
  if (!('legalEntity' in prisma) || !prisma.legalEntity) return null;

  if (explicitEntityId) {
    return prisma.legalEntity.findFirst({
      where: { id: explicitEntityId, tenantId, isActive: true },
    });
  }

  return prisma.legalEntity.findFirst({
    where: { tenantId, isActive: true },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
}

function defaultDriverForCountry(countryCode: string | null | undefined): TaxComplianceDriverType {
  switch ((countryCode ?? '').toUpperCase()) {
    case 'SA':
      return 'ZATCA_SA_V2';
    case 'EG':
      return 'ETA_EG_V1';
    case 'AE':
      return 'FTA_AE_PEPPOL';
    default:
      return 'NONE';
  }
}

export async function registerZatcaRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  async function handleComplianceSubmit(
    request: FastifyRequest,
    reply: FastifyReply,
    forceDriver?: TaxComplianceDriverType
  ) {
    const jwt = request.user as JwtPayload;
    const tenantId = jwt.tenantId;
    const { id } = request.params as { id: string };

    const parsedBody = SubmitComplianceBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      throw new ValidationError('Invalid compliance submission payload', parsedBody.error.flatten());
    }
    const body = parsedBody.data ?? {};

    const invoice = await prisma.invoice.findFirst({
      where: { id, tenantId },
    });
    if (!invoice) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Invoice not found', requestId: request.id },
      });
    }

    const cf = (invoice.customFields as Record<string, unknown>) ?? {};
    const buyer = (cf.buyer as { name?: string; trn?: string; countryCode?: string } | undefined) ?? {};
    const requestedEntityId =
      body.legalEntityId ?? (typeof cf.legalEntityId === 'string' ? cf.legalEntityId : undefined);

    const legalEntity = await resolveLegalEntityForInvoice(prisma, tenantId, requestedEntityId);

    const driver: TaxComplianceDriverType =
      forceDriver ??
      body.driver ??
      (legalEntity?.complianceDriver as TaxComplianceDriverType | undefined) ??
      defaultDriverForCountry(legalEntity?.countryCode ?? 'SA');

    const sellerName =
      legalEntity?.legalName ?? process.env.ZATCA_SELLER_NAME ?? 'NEXUS Company';
    const sellerTrn =
      legalEntity?.taxRegistrationNo ?? process.env.ZATCA_SELLER_TRN ?? '';
    const sellerCountry = legalEntity?.countryCode ?? 'SA';

    // Allocate gap-free monotonic ICV when a LegalEntity exists and driver requires hash chaining.
    let icv: number | undefined;
    if (legalEntity && driver === 'ZATCA_SA_V2') {
      icv = await allocateLegalEntitySequence(
        prisma,
        tenantId,
        legalEntity.id,
        'ZATCA_ICV',
        'GLOBAL'
      );
    }

    const invoiceIso = invoice.createdAt.toISOString();
    const canonicalInvoice: CanonicalTaxInvoice = {
      invoiceId: invoice.id,
      tenantId,
      invoiceNumber: invoice.invoiceNumber,
      issueDate: invoiceIso.split('T')[0],
      issueTime: invoiceIso.split('T')[1].slice(0, 8),
      invoiceType: body.invoiceType ?? 'STANDARD',
      currency: invoice.currency ?? legalEntity?.baseCurrency ?? 'SAR',
      seller: {
        legalEntityId: legalEntity?.id,
        name: sellerName,
        trn: sellerTrn,
        commercialRegNo: legalEntity?.commercialRegNo,
        countryCode: sellerCountry,
        address: (legalEntity?.addressJson as ComplianceAddress | null) ?? null,
      },
      buyer: {
        name: buyer.name ?? invoice.accountId ?? 'Customer',
        trn: buyer.trn,
        type: buyer.trn ? 'B' : 'P',
        countryCode: buyer.countryCode ?? sellerCountry,
      },
      lineItems: parseLineItemsFromInvoiceJson(invoice.lineItems),
      subtotal: Number(invoice.subtotal ?? 0),
      vatTotal: Number(invoice.taxAmount ?? 0),
      total: Number(invoice.total ?? 0),
      icv,
      previousHash: legalEntity?.lastInvoiceHash ?? null,
      driverConfig: (legalEntity?.complianceConfig as Record<string, unknown> | null) ?? null,
    };

    const adapter = getTaxComplianceAdapter(driver);
    await usageGuard.check(tenantId, 'e_invoices', id);
    const result = await adapter.submit(canonicalInvoice);

    // Advance the LegalEntity's monotonic ICV and PIH hash chain on accepted clearance/reporting.
    if (
      legalEntity &&
      (result.status === 'CLEARED' ||
        result.status === 'REPORTED' ||
        result.status === 'SUBMITTED')
    ) {
      await prisma.legalEntity.update({
        where: { id: legalEntity.id },
        data: {
          icvCounter: icv ?? legalEntity.icvCounter + 1,
          lastInvoiceHash: result.invoiceHash,
        },
      });
    }

    const warningsValue =
      result.warnings.length > 0
        ? (result.warnings as Prisma.InputJsonValue)
        : Prisma.JsonNull;
    const errorsValue =
      result.errors.length > 0
        ? (result.errors as Prisma.InputJsonValue)
        : Prisma.JsonNull;

    await prisma.zatcaSubmission.upsert({
      where: { invoiceId: id },
      create: {
        tenantId,
        invoiceId: id,
        invoiceNumber: canonicalInvoice.invoiceNumber,
        status: result.status,
        clearanceStatus: result.clearanceStatus ?? result.reportingStatus ?? null,
        zatcaUuid: result.documentUuid,
        qrCode: result.qrCode ?? null,
        invoiceHash: result.invoiceHash,
        warnings: warningsValue,
        errors: errorsValue,
      },
      update: {
        status: result.status,
        clearanceStatus: result.clearanceStatus ?? result.reportingStatus ?? null,
        zatcaUuid: result.documentUuid,
        qrCode: result.qrCode ?? null,
        invoiceHash: result.invoiceHash,
        warnings: warningsValue,
        errors: errorsValue,
        retryCount: { increment: 1 },
      },
    });

    const responseData = {
      ...result,
      zatcaUuid: result.documentUuid,
      legalEntityId: legalEntity?.id ?? null,
    };

    if (result.status === 'ERROR' || result.status === 'NOT_COMPLIANT') {
      return reply.code(422).send({
        success: false,
        data: responseData,
        error: result.errors.join('; '),
      });
    }

    return reply.send({ success: true, data: responseData });
  }

  // Legacy ZATCA endpoint — preserved for full backward compatibility, now powered by ZatcaSaV2Adapter + LegalEntity.
  app.post(
    '/api/v1/invoices/:id/zatca/submit',
    { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
    async (request, reply) => handleComplianceSubmit(request, reply, 'ZATCA_SA_V2')
  );

  // Driver-agnostic regional tax compliance submission (auto-dispatches ZATCA_SA_V2 / ETA_EG_V1 / FTA_AE_PEPPOL).
  app.post(
    '/api/v1/invoices/:id/tax-compliance/submit',
    { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) },
    async (request, reply) => handleComplianceSubmit(request, reply)
  );

  app.get(
    '/api/v1/invoices/:id/zatca/status',
    { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
    async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      const submission = await prisma.zatcaSubmission.findFirst({
        where: { invoiceId: id, tenantId: jwt.tenantId },
      });
      if (!submission) {
        return reply.send({ success: true, data: { status: 'NOT_SUBMITTED' } });
      }
      return reply.send({ success: true, data: submission });
    }
  );

  app.get(
    '/api/v1/invoices/:id/tax-compliance/status',
    { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
    async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      const submission = await prisma.zatcaSubmission.findFirst({
        where: { invoiceId: id, tenantId: jwt.tenantId },
      });
      if (!submission) {
        return reply.send({ success: true, data: { status: 'NOT_SUBMITTED' } });
      }
      return reply.send({ success: true, data: submission });
    }
  );

  app.get(
    '/api/v1/zatca/submissions',
    { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
    async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const { status } = request.query as { status?: string };
      const submissions = await prisma.zatcaSubmission.findMany({
        where: { tenantId: jwt.tenantId, ...(status ? { status } : {}) },
        orderBy: { submittedAt: 'desc' },
        take: 100,
      });
      return reply.send({ success: true, data: submissions });
    }
  );
}
