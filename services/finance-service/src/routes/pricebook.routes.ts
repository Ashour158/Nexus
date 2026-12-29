import type { FastifyInstance } from 'fastify';
import { isOutboxWriteRefusal, withOutboxContext } from '@nexus/outbox';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { TOPICS } from '@nexus/kafka';
import { NotFoundError, PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { Decimal } from 'decimal.js';
import { precision } from '../lib/settlement-engine.js';
import type { FinancePrisma } from '../prisma.js';

const PriceBookEntrySchema = z.object({
  productId: z.string().cuid(),
  unitPrice: z.union([z.number(), z.string().trim().regex(/^\d+(?:\.\d+)?$/)]).transform(value => Number(value)).pipe(z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)),
  minQty: z.number().int().positive().optional(),
  discountPct: z.number().min(0).max(100).optional(),
});

const PriceBookSchema = z.object({
  name: z.string().trim().min(1).max(200),
  code: z.string().optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
  validFrom: z.coerce.date().optional(),
  validTo: z.coerce.date().optional(),
  tiers: z.array(z.string()).optional(),
  entries: z.array(PriceBookEntrySchema).default([]),
});

const UpdatePriceBookSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    code: z.string().nullable().optional(),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
    validFrom: z.coerce.date().nullable().optional(),
    validTo: z.coerce.date().nullable().optional(),
    tiers: z.array(z.string()).optional(),
    // When provided, the entry set is REPLACED wholesale (delete + re-create).
    entries: z.array(PriceBookEntrySchema).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });

const IdParam = z.object({ id: z.string().min(1) });

/**
 * Records a catalog lifecycle event on the transactional outbox so downstream
 * consumers (CPQ cache invalidation, audit) observe price-book mutations. Using
 * the outbox keeps the write durable without threading a Kafka producer through
 * the catalog routes.
 */
async function emitPriceBookEvent(
  prisma: Pick<FinancePrisma, 'outboxMessage'>,
  tenantId: string,
  type: string,
  priceBookId: string,
  payload: Record<string, unknown>
): Promise<void> {
  await prisma.outboxMessage.create({
    data: {
      topic: TOPICS.QUOTES,
      key: priceBookId,
      payload: { type, tenantId, occurredAt: new Date().toISOString(), ...payload } as never,
      tenantId,
      aggregateType: 'price_book',
      aggregateId: priceBookId,
      eventType: type,
      status: 'PENDING',
      retryCount: 0,
    },
    }).catch((err: unknown) => {
    // A refused row is a bug in what we wrote, not a broker blip: it must
    // not be logged and forgotten, because the event then never exists.
    if (isOutboxWriteRefusal(err)) {
      throw withOutboxContext(err, { service: 'finance-service', model: 'PriceBookEntry', eventType: type });
    }
    throw err;
  });
}

async function validateBook(
  db: Pick<FinancePrisma,'product'>, tenantId: string, currency: string,
  validFrom: Date | null | undefined, validTo: Date | null | undefined,
  entries?: z.infer<typeof PriceBookEntrySchema>[],
) {
  if (validFrom && validTo && validTo <= validFrom) throw new ValidationError('End the price book after its start.');
  if (!entries?.length) return;
  const levels = new Set<string>();
  for (const item of entries) {
    const key = item.productId + '/' + (item.minQty ?? 1);
    if (levels.has(key)) throw new ValidationError('Each quantity threshold must be unique for that product.');
    levels.add(key);
    if (new Decimal(item.unitPrice).dp() > precision(currency)) {
      throw new ValidationError('Enter a unit price that can be stored in this currency.');
    }
  }
  const ids = [...new Set(entries.map(row => row.productId))];
  const count = await db.product.count({ where: { tenantId, id: { in: ids }, isActive: true } });
  if (count !== ids.length) throw new ValidationError('Choose active products in this workspace.');
}

export async function registerPriceBookRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.get('/price-books', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const rows = await prisma.priceBook.findMany({
          where: { tenantId: jwt.tenantId, deletedAt: null },
          include: { entries: true },
          orderBy: { createdAt: 'desc' },
        });
        return reply.send({ success: true, data: rows });
      });

      r.post('/price-books', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.CREATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const parsed = PriceBookSchema.parse(request.body);
        const row = await prisma.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('pricebook'), hashtext(${jwt.tenantId}))`;
          await validateBook(tx, jwt.tenantId, parsed.currency ?? 'USD', parsed.validFrom, parsed.validTo, parsed.entries);
          if (parsed.isDefault) {
            await tx.priceBook.updateMany({
              where: { tenantId: jwt.tenantId, isDefault: true, deletedAt: null },
              data: { isDefault: false },
            });
          }
          const row = await tx.priceBook.create({
            data: {
              tenantId: jwt.tenantId,
              name: parsed.name,
              code: parsed.code,
              currency: parsed.currency ?? 'USD',
              isDefault: parsed.isDefault ?? false,
              isActive: parsed.isActive ?? true,
              validFrom: parsed.validFrom,
              validTo: parsed.validTo,
              tiers: parsed.tiers ?? [],
              entries: {
                create: parsed.entries.map((entry) => ({
                  tenantId: jwt.tenantId,
                  productId: entry.productId,
                  unitPrice: entry.unitPrice,
                  minQty: entry.minQty ?? 1,
                  discountPct: entry.discountPct ?? 0,
                })),
              },
            },
            include: { entries: true },
          });
          await emitPriceBookEvent(tx, jwt.tenantId, 'pricebook.created', row.id, { name: row.name });
          return row;
        });
        return reply.code(201).send({ success: true, data: row });
      });

      r.patch('/price-books/:id', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.UPDATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { id } = IdParam.parse(request.params);
        const parsed = UpdatePriceBookSchema.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const data = parsed.data;
        const row = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('pricebook'), hashtext(${jwt.tenantId}))`;
          const existing = await tx.priceBook.findFirst({ where: { id, tenantId: jwt.tenantId, deletedAt: null } });
          if (!existing) throw new NotFoundError('PriceBook', id);
          if (data.currency && data.currency !== existing.currency && data.entries === undefined) {
            throw new ValidationError('Provide updated prices when changing currency.');
          }
          await validateBook(tx, jwt.tenantId, data.currency ?? existing.currency,
            data.validFrom === undefined ? existing.validFrom : data.validFrom,
            data.validTo === undefined ? existing.validTo : data.validTo, data.entries);
          if (data.isDefault === true) {
            await tx.priceBook.updateMany({
              where: { tenantId: jwt.tenantId, isDefault: true, id: { not: id } },
              data: { isDefault: false },
            });
          }
          if (data.entries !== undefined) {
            await tx.priceBookEntry.deleteMany({ where: { tenantId: jwt.tenantId, priceBookId: id } });
            await tx.priceBookEntry.createMany({
              data: data.entries.map((entry) => ({
                tenantId: jwt.tenantId,
                priceBookId: id,
                productId: entry.productId,
                unitPrice: entry.unitPrice,
                minQty: entry.minQty ?? 1,
                discountPct: entry.discountPct ?? 0,
              })),
            });
          }
          const updated = await tx.priceBook.update({
            where: { id, tenantId: jwt.tenantId, deletedAt: null },
            data: {
              name: data.name,
              code: data.code,
              currency: data.currency,
              isDefault: data.isDefault,
              isActive: data.isActive,
              validFrom: data.validFrom,
              validTo: data.validTo,
              tiers: data.tiers,
            },
            include: { entries: true },
          });
          await emitPriceBookEvent(tx, jwt.tenantId, 'pricebook.updated', updated.id, { name: updated.name });
          return updated;
        });
        return reply.send({ success: true, data: row });
      });

      r.delete('/price-books/:id', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.DELETE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { id } = IdParam.parse(request.params);
        await prisma.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('pricebook'), hashtext(${jwt.tenantId}))`;
          const existing = await tx.priceBook.findFirst({ where: { id, tenantId: jwt.tenantId, deletedAt: null } });
          if (!existing) throw new NotFoundError('PriceBook', id);
          await tx.priceBook.update({ where: { id, tenantId: jwt.tenantId }, data: { deletedAt: new Date(), isActive: false, isDefault: false } });
          await emitPriceBookEvent(tx, jwt.tenantId, 'pricebook.deleted', id, { name: existing.name });
        });
        return reply.send({ success: true, data: { id, deleted: true } });
      });
    },
    { prefix: '/api/v1' }
  );
}
