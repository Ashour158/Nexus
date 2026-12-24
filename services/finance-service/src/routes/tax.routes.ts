import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, BusinessRuleError } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { rateFraction } from '../lib/tax-rate.js';

const ZoneSchema = z.object({
  name: z.string().trim().min(1),
  country: z.string().trim().regex(/^[a-z]{2}$/i).toUpperCase(),
  isActive: z.boolean().optional(),
});

const RateSchema = z.object({
  zoneId: z.string().cuid(),
  name: z.string().trim().min(1),
  code: z.string().min(1),
  rate: rateFraction,
  taxType: z.string().optional(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

export async function registerTaxRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.get('/tax-zones', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const rows = await prisma.taxZone.findMany({
          where: { tenantId: jwt.tenantId },
          include: { rates: true },
          orderBy: { createdAt: 'desc' },
        });
        return reply.send({ success: true, data: rows });
      });

      r.post('/tax-zones', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const parsed = ZoneSchema.parse(request.body);
        const row = await prisma.taxZone.create({
          data: { tenantId: jwt.tenantId, ...parsed },
        });
        return reply.code(201).send({ success: true, data: row });
      });

      r.patch('/tax-zones/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const { tenantId } = request.user as JwtPayload;
        const data = ZoneSchema.partial().parse(request.body);
        const row = await prisma.taxZone.update({ where: { id, tenantId }, data });
        return reply.send({ success: true, data: row });
      });

      r.get('/tax-rates', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const rows = await prisma.taxRate.findMany({
          where: { tenantId: jwt.tenantId },
          include: { zone: true },
          orderBy: { createdAt: 'desc' },
        });
        return reply.send({ success: true, data: rows });
      });

      r.post('/tax-rates', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const parsed = RateSchema.parse(request.body);
        const { tenantId } = jwt;
        const row = await prisma.$transaction(async tx => {
          const zone = await tx.taxZone.findFirst({ where: { id: parsed.zoneId, tenantId, isActive: true } });
          if (!zone?.country) throw new BusinessRuleError('Choose an active zone with a VAT country.');
          if (parsed.isDefault) {
            await tx.taxRate.updateMany({
              where: { tenantId, zoneId: parsed.zoneId, isDefault: true },
              data: { isDefault: false },
            });
          }
          return tx.taxRate.create({ data: {
            tenantId, ...parsed, taxType: parsed.taxType ?? 'VAT',
            isDefault: parsed.isDefault ?? false, isActive: parsed.isActive ?? true,
          } });
        }, { isolationLevel: 'Serializable' });
        return reply.code(201).send({ success: true, data: row });
      });

      r.patch('/tax-rates/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const parsed = RateSchema.partial().parse(request.body);
        const { tenantId } = request.user as JwtPayload;
        const row = await prisma.$transaction(async tx => {
          const existing = await tx.taxRate.findFirst({ where: { id, tenantId } });
          if (!existing) throw new BusinessRuleError('Tax rate not found.');
          const zoneId = parsed.zoneId ?? existing.zoneId;
          if (parsed.zoneId || parsed.isActive) {
            const zone = await tx.taxZone.findFirst({ where: { id: zoneId, tenantId, isActive: true } });
            if (!zone?.country) throw new BusinessRuleError('Choose an active zone with a VAT country.');
          }
          if (parsed.isDefault ?? existing.isDefault) {
            await tx.taxRate.updateMany({
              where: { tenantId, zoneId, isDefault: true, id: { not: id } },
              data: { isDefault: false },
            });
          }
          return tx.taxRate.update({ where: { id, tenantId }, data: parsed });
        }, { isolationLevel: 'Serializable' });
        return reply.send({ success: true, data: row });
      });
    },
    { prefix: '/api/v1' }
  );
}

