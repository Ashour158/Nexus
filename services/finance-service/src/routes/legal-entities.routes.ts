import { jurisdictionEnabled } from '../lib/external-providers.js';
import { patchSchema } from '@nexus/validation';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requirePermission,
  NotFoundError,
  ValidationError,
} from '@nexus/service-utils';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import {
  getTaxComplianceAdapter,
  type ComplianceAddress,
  type TaxComplianceDriverType,
} from '../lib/tax-compliance/index.js';

const AddressSchema = z
  .object({
    street: z.string().max(200).optional(),
    buildingNumber: z.string().max(40).optional(),
    city: z.string().max(120).optional(),
    postalCode: z.string().max(40).optional(),
    region: z.string().max(120).optional(),
    countryCode: z.string().length(2).optional(),
  })
  .optional()
  .nullable();

const LegalEntityCreateSchema = z.object({
  code: z
    .string()
    .min(2)
    .max(32)
    .regex(/^[A-Za-z0-9_-]+$/, 'Entity code must be alphanumeric (with - or _)'),
  legalName: z.string().min(2).max(200),
  commercialRegNo: z.string().max(80).optional().nullable(),
  taxRegistrationNo: z.string().min(3).max(64),
  countryCode: z.string().length(2).default('SA'),
  baseCurrency: z.string().length(3).default('SAR'),
  addressJson: AddressSchema,
  bankIban: z.string().max(64).optional().nullable(),
  bankSwift: z.string().max(32).optional().nullable(),
  complianceDriver: z
    .enum(['NONE', 'ZATCA_SA_V2', 'ETA_EG_V1', 'FTA_AE_PEPPOL'])
    .default('NONE'),
  complianceConfig: z.record(z.string(), z.unknown()).optional().nullable(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const LegalEntityUpdateSchema = patchSchema(LegalEntityCreateSchema);

function sanitizeLegalEntity<T extends { encryptedCredentials?: string | null }>(row: T) {
  const { encryptedCredentials, ...rest } = row;
  return {
    ...rest,
    hasCredentials: Boolean(encryptedCredentials),
  };
}

/**
 * Multi-Entity Legal Subsidiary CRUD + Compliance Pre-Flight Validator.
 * Mounted under `/api/v1/tax-rates/legal-entities` (authorized under `quotes` / `SETTINGS`).
 */
export async function registerLegalEntitiesRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.get(
        '/tax-rates/legal-entities',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const query = request.query as { activeOnly?: string };
          const activeOnly = query.activeOnly === 'true';
          const rows = await prisma.legalEntity.findMany({
            where: {
              tenantId: jwt.tenantId,
              ...(activeOnly ? { isActive: true } : {}),
            },
            orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
          });
          return reply.send({
            success: true,
            data: rows.map(sanitizeLegalEntity),
          });
        }
      );

      r.get(
        '/tax-rates/legal-entities/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const row = await prisma.legalEntity.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!row) throw new NotFoundError('LegalEntity', id);
          return reply.send({ success: true, data: sanitizeLegalEntity(row) });
        }
      );

      r.post(
        '/tax-rates/legal-entities',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const parsed = LegalEntityCreateSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid legal entity payload', parsed.error.flatten());
          }
          const data = parsed.data;
          const normalizedCode = data.code.trim().toUpperCase();

          if (data.isDefault) {
            await prisma.legalEntity.updateMany({
              where: { tenantId: jwt.tenantId, isDefault: true },
              data: { isDefault: false },
            });
          }

          const created = await prisma.legalEntity.create({
            data: {
              tenantId: jwt.tenantId,
              code: normalizedCode,
              legalName: data.legalName.trim(),
              commercialRegNo: data.commercialRegNo ?? null,
              taxRegistrationNo: data.taxRegistrationNo.trim(),
              countryCode: data.countryCode.toUpperCase(),
              baseCurrency: data.baseCurrency.toUpperCase(),
              addressJson: data.addressJson
                ? (data.addressJson as Prisma.InputJsonValue)
                : Prisma.JsonNull,
              bankIban: data.bankIban ?? null,
              bankSwift: data.bankSwift ?? null,
              complianceDriver: data.complianceDriver,
              complianceConfig: data.complianceConfig
                ? (data.complianceConfig as Prisma.InputJsonValue)
                : Prisma.JsonNull,
              isDefault: data.isDefault ?? false,
              isActive: data.isActive ?? true,
            },
          });

          return reply.code(201).send({
            success: true,
            data: sanitizeLegalEntity(created),
          });
        }
      );

      r.patch(
        '/tax-rates/legal-entities/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const parsed = LegalEntityUpdateSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid legal entity update payload', parsed.error.flatten());
          }
          const existing = await prisma.legalEntity.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!existing) throw new NotFoundError('LegalEntity', id);

          const data = parsed.data;
          if (data.isDefault) {
            await prisma.legalEntity.updateMany({
              where: { tenantId: jwt.tenantId, isDefault: true, id: { not: id } },
              data: { isDefault: false },
            });
          }

          const updated = await prisma.legalEntity.update({
            where: { id },
            data: {
              ...(data.code !== undefined ? { code: data.code.trim().toUpperCase() } : {}),
              ...(data.legalName !== undefined ? { legalName: data.legalName.trim() } : {}),
              ...(data.commercialRegNo !== undefined ? { commercialRegNo: data.commercialRegNo } : {}),
              ...(data.taxRegistrationNo !== undefined
                ? { taxRegistrationNo: data.taxRegistrationNo.trim() }
                : {}),
              ...(data.countryCode !== undefined
                ? { countryCode: data.countryCode.toUpperCase() }
                : {}),
              ...(data.baseCurrency !== undefined
                ? { baseCurrency: data.baseCurrency.toUpperCase() }
                : {}),
              ...(data.addressJson !== undefined
                ? {
                    addressJson: data.addressJson
                      ? (data.addressJson as Prisma.InputJsonValue)
                      : Prisma.JsonNull,
                  }
                : {}),
              ...(data.bankIban !== undefined ? { bankIban: data.bankIban } : {}),
              ...(data.bankSwift !== undefined ? { bankSwift: data.bankSwift } : {}),
              ...(data.complianceDriver !== undefined
                ? { complianceDriver: data.complianceDriver }
                : {}),
              ...(data.complianceConfig !== undefined
                ? {
                    complianceConfig: data.complianceConfig
                      ? (data.complianceConfig as Prisma.InputJsonValue)
                      : Prisma.JsonNull,
                  }
                : {}),
              ...(data.isDefault !== undefined ? { isDefault: data.isDefault } : {}),
              ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
            },
          });

          return reply.send({ success: true, data: sanitizeLegalEntity(updated) });
        }
      );

      r.post(
        '/tax-rates/legal-entities/:id/set-default',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const existing = await prisma.legalEntity.findFirst({
            where: { id, tenantId: jwt.tenantId, isActive: true },
          });
          if (!existing) throw new NotFoundError('LegalEntity', id);

          await prisma.legalEntity.updateMany({
            where: { tenantId: jwt.tenantId, isDefault: true, id: { not: id } },
            data: { isDefault: false },
          });
          const updated = await prisma.legalEntity.update({
            where: { id },
            data: { isDefault: true },
          });
          return reply.send({ success: true, data: sanitizeLegalEntity(updated) });
        }
      );

      r.delete(
        '/tax-rates/legal-entities/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const existing = await prisma.legalEntity.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!existing) throw new NotFoundError('LegalEntity', id);

          // Soft-deactivate so historical invoices retain their LegalEntity reference & ICV audit trail.
          const deactivated = await prisma.legalEntity.update({
            where: { id },
            data: { isActive: false, isDefault: false },
          });
          return reply.send({ success: true, data: sanitizeLegalEntity(deactivated) });
        }
      );

      r.post(
        '/tax-rates/legal-entities/:id/validate-compliance',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const entity = await prisma.legalEntity.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!entity) throw new NotFoundError('LegalEntity', id);

          const driver = entity.complianceDriver as TaxComplianceDriverType;
          if (!jurisdictionEnabled(driver, entity.countryCode)) return reply.code(503).send({ success: false, error: 'External tax providers are disabled' });
          const adapter = getTaxComplianceAdapter(driver);
          const issues = adapter.validate({
            invoiceId: 'preflight',
            tenantId: jwt.tenantId,
            invoiceNumber: `TEST-${entity.code}-000001`,
            issueDate: new Date().toISOString().split('T')[0],
            issueTime: '12:00:00',
            invoiceType: 'STANDARD',
            currency: entity.baseCurrency,
            seller: {
              legalEntityId: entity.id,
              name: entity.legalName,
              trn: entity.taxRegistrationNo,
              commercialRegNo: entity.commercialRegNo,
              countryCode: entity.countryCode,
              address: (entity.addressJson as ComplianceAddress | null) ?? null,
            },
            buyer: {
              name: 'Preflight Test Buyer',
              countryCode: entity.countryCode,
            },
            lineItems: [
              {
                description: 'Compliance pre-flight test line',
                quantity: 1,
                unitPrice: 100,
                vatRate: 0.15,
                vatAmount: 15,
                lineTotal: 100,
              },
            ],
            subtotal: 100,
            vatTotal: 15,
            total: 115,
            icv: entity.icvCounter + 1,
            previousHash: entity.lastInvoiceHash,
          });

          const valid = issues.every((i) => i.severity !== 'ERROR');
          return reply.send({
            success: true,
            data: {
              legalEntityId: entity.id,
              driver,
              valid,
              icvCounter: entity.icvCounter,
              hasChainedHash: Boolean(entity.lastInvoiceHash),
              issues,
            },
          });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
