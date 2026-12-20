import { evaluateQuotePricing } from '../services/quotes.service.js';
import { checkDocumentCurrency } from '../lib/settlement-engine.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requirePermission,
  NotFoundError,
  ValidationError,
} from '@nexus/service-utils';
import { CpqPriceRequestSchema } from '@nexus/validation';
import type { FinancePrisma } from '../prisma.js';
import {
  CpqPricingEngine,
  type CpqPricingRequestEx,
} from '../cpq/pricing-engine.js';

const CpqPriceExtendedSchema = CpqPriceRequestSchema.extend({
  priceBookId: z.string().min(1).optional().nullable(),
  legalEntityId: z.string().min(1).optional().nullable(),
  jurisdiction: z.string().min(1).max(32).optional().nullable(),
  taxMode: z.enum(['EXCLUSIVE', 'INCLUSIVE']).optional(),
});

const MarginRuleCreateSchema = z
  .object({
    name: z.string().min(2).max(160),
    legalEntityId: z.string().min(1).optional().nullable(),
    priceBookId: z.string().min(1).optional().nullable(),
    productCategory: z.string().min(1).max(120).optional().nullable(),
    productId: z.string().min(1).optional().nullable(),
    minMarginPct: z.number().min(0).max(100),
    warnMarginPct: z.number().min(0).max(100).optional().nullable(),
    approverRole: z.string().min(1).max(80).optional().nullable(),
    priority: z.number().int().min(-1000).max(1000).optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (d) =>
      d.warnMarginPct === undefined ||
      d.warnMarginPct === null ||
      d.warnMarginPct >= d.minMarginPct,
    {
      message: 'warnMarginPct must be greater than or equal to minMarginPct',
      path: ['warnMarginPct'],
    }
  );

const MarginRuleUpdateSchema = z
  .object({
    name: z.string().min(2).max(160).optional(),
    legalEntityId: z.string().min(1).optional().nullable(),
    priceBookId: z.string().min(1).optional().nullable(),
    productCategory: z.string().min(1).max(120).optional().nullable(),
    productId: z.string().min(1).optional().nullable(),
    minMarginPct: z.number().min(0).max(100).optional(),
    warnMarginPct: z.number().min(0).max(100).optional().nullable(),
    approverRole: z.string().min(1).max(80).optional().nullable(),
    priority: z.number().int().min(-1000).max(1000).optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (d) =>
      d.minMarginPct === undefined ||
      d.warnMarginPct === undefined ||
      d.warnMarginPct === null ||
      d.warnMarginPct >= d.minMarginPct,
    {
      message: 'warnMarginPct must be greater than or equal to minMarginPct',
      path: ['warnMarginPct'],
    }
  );

/**
 * Exposes the CPQ pricing engine (Section 40) as `POST /api/v1/cpq/price`,
 * the live rep margin & discount simulator (`POST /api/v1/cpq/simulate`),
 * and tenant/entity/category `MarginRule` management (`/api/v1/cpq/margin-rules`).
 */
export async function registerCpqRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  const engine = new CpqPricingEngine(prisma);

  await app.register(
    async (r) => {
      r.get(
        '/cpq/validate-promo',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.CREATE) },
        async (request, reply) => {
          const raw = request.query as { code?: string };
          const parsed = z
            .object({ code: z.string().min(1).max(50) })
            .safeParse({ code: raw.code });
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const code = parsed.data.code.trim().toUpperCase();
          const row = await prisma.promoCode.findFirst({
            where: { tenantId: jwt.tenantId, code, isActive: true },
          });
          const now = new Date();
          if (
            !row ||
            (row.validFrom && row.validFrom > now) ||
            (row.validUntil && row.validUntil < now) ||
            (row.maxUses !== null && row.uses >= row.maxUses)
          ) {
            return reply.send({
              success: true,
              data: { valid: false as const },
            });
          }
          return reply.send({
            success: true,
            data: {
              valid: true as const,
              name: row.description ?? row.code,
              discountPercent: row.discountPercent,
            },
          });
        }
      );

      r.post(
        '/cpq/price',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.CREATE) },
        async (request, reply) => {
          const parsed = CpqPriceExtendedSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const input: CpqPricingRequestEx = {
            tenantId: jwt.tenantId,
            dealId: parsed.data.dealId,
            accountId: parsed.data.accountId,
            currency: parsed.data.currency,
            paymentTerms: parsed.data.paymentTerms,
            appliedPromos: parsed.data.appliedPromos,
            items: parsed.data.items,
            priceBookId: parsed.data.priceBookId,
            legalEntityId: parsed.data.legalEntityId,
            jurisdiction: parsed.data.jurisdiction,
            taxMode: parsed.data.taxMode,
          };
          checkDocumentCurrency(input.currency);
          const raw = await engine.calculate(input);
          const result = { ...raw, ...await evaluateQuotePricing(prisma, jwt.tenantId, input.currency, raw, input.items) };
          return reply.send({ success: true, data: result });
        }
      );

      /**
       * Live Rep Margin & Discount Simulator (v2.0 Engine 4).
       * Runs the full 10-rule CPQ waterfall + MarginRule guardrails without persisting
       * a quote or burning promo redemptions, returning margin health status (`GREEN` |
       * `AMBER` | `RED`), required approver role, and per-line margin breakdown.
       */
      r.post(
        '/cpq/simulate',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) },
        async (request, reply) => {
          const parsed = CpqPriceExtendedSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid simulation payload', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const input: CpqPricingRequestEx = {
            tenantId: jwt.tenantId,
            dealId: parsed.data.dealId,
            accountId: parsed.data.accountId,
            currency: parsed.data.currency,
            paymentTerms: parsed.data.paymentTerms,
            appliedPromos: parsed.data.appliedPromos,
            items: parsed.data.items,
            priceBookId: parsed.data.priceBookId,
            legalEntityId: parsed.data.legalEntityId,
            jurisdiction: parsed.data.jurisdiction,
            taxMode: parsed.data.taxMode,
          };
          checkDocumentCurrency(input.currency);
          const raw = await engine.calculate(input);
          const pricing = { ...raw, ...await evaluateQuotePricing(prisma, jwt.tenantId, input.currency, raw, input.items) };

          const hasMarginBreach = Boolean(
            pricing.marginApproverRole ||
              pricing.lineMargins?.some((l) => l.floorBreached) ||
              pricing.approvalReasons.some((reason) =>
                reason.toLowerCase().includes('margin')
              )
          );
          const hasMarginWarning = Boolean(
            (pricing.marginWarnings && pricing.marginWarnings.length > 0) ||
              pricing.lineMargins?.some((l) => l.warningTriggered)
          );

          const marginHealth: 'GREEN' | 'AMBER' | 'RED' | 'UNKNOWN' =
            pricing.marginPercent === undefined
              ? 'UNKNOWN'
              : hasMarginBreach
                ? 'RED'
                : hasMarginWarning
                  ? 'AMBER'
                  : 'GREEN';

          return reply.send({
            success: true,
            data: {
              ...pricing,
              simulation: {
                marginHealth,
                approvalRequired: pricing.approvalRequired,
                approverRole: pricing.policy.requiredApprovers.join(', ') || null,
                policyVersion: pricing.policy.policyVersion, requiredApprovalLevel: pricing.requiredApprovalLevel,
                appliedRule: pricing.marginRuleApplied ?? null,
                warnings: pricing.marginWarnings ?? [],
                lineMargins: pricing.lineMargins ?? [],
              },
            },
          });
        }
      );

      // ─── MarginRule CRUD ────────────────────────────────────────────────────

      r.get(
        '/cpq/margin-rules',
        { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const query = request.query as { activeOnly?: string };
          const rows = await prisma.marginRule.findMany({
            where: {
              tenantId: jwt.tenantId,
              ...(query.activeOnly === 'true' ? { isActive: true } : {}),
            },
            orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
          });
          return reply.send({ success: true, data: rows });
        }
      );

      r.post(
        '/cpq/margin-rules',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const parsed = MarginRuleCreateSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid margin rule payload', parsed.error.flatten());
          }
          const d = parsed.data;
          const created = await prisma.marginRule.create({
            data: {
              tenantId: jwt.tenantId,
              name: d.name.trim(),
              legalEntityId: d.legalEntityId ?? null,
              priceBookId: d.priceBookId ?? null,
              productCategory: d.productCategory?.trim() ?? null,
              productId: d.productId ?? null,
              minMarginPct: d.minMarginPct,
              warnMarginPct: d.warnMarginPct ?? null,
              approverRole: d.approverRole?.trim() ?? null,
              priority: d.priority ?? 0,
              isActive: d.isActive ?? true,
            },
          });
          return reply.code(201).send({ success: true, data: created });
        }
      );

      r.patch(
        '/cpq/margin-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const parsed = MarginRuleUpdateSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid margin rule update payload', parsed.error.flatten());
          }
          const existing = await prisma.marginRule.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!existing) throw new NotFoundError('MarginRule', id);

          const d = parsed.data;
          const updated = await prisma.marginRule.update({
            where: { id },
            data: {
              ...(d.name !== undefined ? { name: d.name.trim() } : {}),
              ...(d.legalEntityId !== undefined ? { legalEntityId: d.legalEntityId } : {}),
              ...(d.priceBookId !== undefined ? { priceBookId: d.priceBookId } : {}),
              ...(d.productCategory !== undefined
                ? { productCategory: d.productCategory?.trim() ?? null }
                : {}),
              ...(d.productId !== undefined ? { productId: d.productId } : {}),
              ...(d.minMarginPct !== undefined ? { minMarginPct: d.minMarginPct } : {}),
              ...(d.warnMarginPct !== undefined ? { warnMarginPct: d.warnMarginPct } : {}),
              ...(d.approverRole !== undefined
                ? { approverRole: d.approverRole?.trim() ?? null }
                : {}),
              ...(d.priority !== undefined ? { priority: d.priority } : {}),
              ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
            },
          });
          return reply.send({ success: true, data: updated });
        }
      );

      r.delete(
        '/cpq/margin-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const existing = await prisma.marginRule.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!existing) throw new NotFoundError('MarginRule', id);

          await prisma.marginRule.delete({ where: { id } });
          return reply.send({ success: true, data: { id, deleted: true } });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
