import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';

const CurrencySchema = z.object({
  code: z.string().min(3).max(3).toUpperCase(),
  name: z.string().min(1),
  symbol: z.string().min(1),
  isBase: z.boolean().optional(),
  isActive: z.boolean().optional(),
  decimalPlaces: z.number().int().min(0).max(6).optional(),
});

const ExchangeRateSchema = z.object({
  fromCurrency: z.string().min(3).max(3).toUpperCase(),
  toCurrency: z.string().min(3).max(3).toUpperCase(),
  rate: z.coerce.number().positive(),
  source: z.string().optional(),
  effectiveFrom: z.coerce.date().optional(),
  effectiveTo: z.coerce.date().optional(),
});

export async function registerCurrencyRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.get('/currencies', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const rows = await prisma.currency.findMany({
          where: { tenantId: jwt.tenantId },
          orderBy: [{ isBase: 'desc' }, { code: 'asc' }],
        });
        return reply.send({ success: true, data: rows });
      });

      r.post('/currencies', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { initialBaseOnly, ...parsed } = CurrencySchema.extend({ initialBaseOnly: z.boolean().optional() }).parse(request.body);
        const tenantId = jwt.tenantId;
        if (parsed.isBase && parsed.isActive === false) return reply.code(422).send({ success:false, error:{message:'The base currency must be active.'} });
        const row = await prisma.$transaction(async tx => {
          if (parsed.isBase) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('currency'), hashtext(${tenantId}))`;
            if (initialBaseOnly) {
              const current = await tx.currency.findFirst({where:{tenantId, isBase:true, isActive:true}});
              if (current) return current.code === parsed.code ? current : null;
            }
            await tx.currency.updateMany({ where: { tenantId, isBase:true }, data: { isBase:false } });
            if (initialBaseOnly) {
              const found = await tx.currency.findFirst({where:{tenantId,code:parsed.code}});
              if (found) return tx.currency.update({where:{id:found.id,tenantId},data:{isBase:true,isActive:true}});
            }
          }
          return tx.currency.create({ data: { tenantId, ...parsed } });
        });
        if (!row) return reply.code(409).send({success:false,error:{message:'Base currency changed. Refresh setup.'}});
        return reply.code(201).send({ success: true, data: row });
      });

      r.patch('/currencies/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const {expectedBase, ...parsed} = CurrencySchema.partial().extend({
          expectedBase:z.string().length(3).nullable().optional(),
        }).parse(request.body);
        const tenantId = jwt.tenantId;
        const row = await prisma.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('currency'), hashtext(${tenantId}))`;
          const current = await tx.currency.findFirstOrThrow({where:{id,tenantId}});
          if (parsed.isBase && expectedBase !== undefined) {
            const previous = await tx.currency.findFirst({where:{tenantId,isBase:true,isActive:true}});
            if ((previous?.code ?? null) !== expectedBase) return null;
          }
          if ((current.isBase && (parsed.isBase === false || parsed.isActive === false)) ||
              (parsed.isBase && !(parsed.isActive ?? current.isActive))) return null;
          if (parsed.isBase) await tx.currency.updateMany({where:{tenantId,isBase:true},data:{isBase:false}});
          return tx.currency.update({where:{id,tenantId},data:parsed});
        });
        if (!row) return reply.code(409).send({success:false,error:{message:'Base currency changed or is inactive. Refresh before selecting an active base.'}});
        return reply.send({ success: true, data: row });
      });

      r.delete('/currencies/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const tenantId = (request.user as JwtPayload).tenantId;
        const deleted = await prisma.currency.deleteMany({ where: { id, tenantId, isBase:false } });
        if (!deleted.count) return reply.code(409).send({success:false,error:{message:'Only an existing non-base currency can be deleted.'}});
        return reply.send({ success: true, data: { id, deleted: true } });
      });

      r.get('/exchange-rates', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const rows = await prisma.exchangeRate.findMany({
          where: { tenantId: jwt.tenantId },
          orderBy: { effectiveFrom: 'desc' },
        });
        return reply.send({ success: true, data: rows });
      });

      r.post('/exchange-rates', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const parsed = ExchangeRateSchema.parse(request.body);
        const row = await prisma.exchangeRate.create({
          data: {
            tenantId: jwt.tenantId,
            fromCurrency: parsed.fromCurrency,
            toCurrency: parsed.toCurrency,
            rate: parsed.rate,
            source: parsed.source ?? 'manual',
            effectiveFrom: parsed.effectiveFrom ?? new Date(),
            effectiveTo: parsed.effectiveTo,
          },
        });
        return reply.code(201).send({ success: true, data: row });
      });

      r.patch('/exchange-rates/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const parsed = ExchangeRateSchema.partial().parse(request.body);
        const row = await prisma.exchangeRate.update({
          where: { id, tenantId: (request.user as JwtPayload).tenantId },
          data: parsed,
        });
        return reply.send({ success: true, data: row });
      });
    },
    { prefix: '/api/v1' }
  );
}

