import { randomUUID } from 'node:crypto';
import { submitInvoice } from '../use-cases/clearance.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import type { TaxComplianceDriverType } from '../lib/tax-compliance/index.js';

const SubmitComplianceBodySchema = z
  .object({
    legalEntityId: z.string().min(1).optional(),
    driver: z.enum(['NONE', 'ZATCA_SA_V2', 'ETA_EG_V1', 'FTA_AE_PEPPOL']).optional(),
    invoiceType: z.enum(['STANDARD', 'SIMPLIFIED', 'CREDIT_NOTE', 'DEBIT_NOTE']).optional(),
  })
  .optional();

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

    if (!legalEntity) throw new ValidationError('Select an active legal entity before submitting an invoice');
    const result = await submitInvoice(prisma, invoice, {
      tenantId, legalEntityId: legalEntity.id, driver, invoiceType: body.invoiceType ?? 'STANDARD',
      buyer: { name: buyer.name ?? invoice.accountId, trn: buyer.trn, countryCode: buyer.countryCode },
      documentUuid: randomUUID(), correlationId: request.id,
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
