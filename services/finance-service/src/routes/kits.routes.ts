import { catalogPrices, productAvailability } from '../services/product-window.js';
import { Money, checkDocumentCurrency, precision } from '../lib/settlement-engine.js';
import type { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FastifyInstance } from 'fastify';
import { isOutboxWriteRefusal, withOutboxContext } from '@nexus/outbox';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { TOPICS } from '@nexus/kafka';
import { NotFoundError, PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';

const KitItemSchema = z.object({
  productId: z.string().trim().min(1).max(160),
  quantity: z.number().int().positive().max(1000000).optional(),
  unitPrice: z.number().nonnegative().optional().nullable(),
  isOptional: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

const KitSchema = z.object({
  name: z.string().trim().min(1).max(180),
  sku: z.string().optional(),
  description: z.string().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  listPrice: z.coerce.number().nonnegative(),
  isActive: z.boolean().optional(),
  allowItemOverride: z.boolean().optional(),
  items: z.array(KitItemSchema).min(1).max(100),
});

const UpdateKitSchema = z
  .object({
    name: z.string().trim().min(1).max(180).optional(),
    sku: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    listPrice: z.coerce.number().nonnegative().optional(),
    isActive: z.boolean().optional(),
    allowItemOverride: z.boolean().optional(),
    // When provided, the item set is REPLACED wholesale (delete + re-create).
    items: z.array(KitItemSchema).min(1).max(100).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field is required' });

type Component = { productId:string; quantity?:number; isOptional?:boolean; unitPrice?:unknown };

// Kits expand to current catalog lines. Never derive a foreign price from
// exchange rates or disclose the local cost, floor or arbitrary custom fields.
function publicOffers(product: {currency:string; customFields:unknown}) {
  return catalogPrices(product.customFields, product.currency)
    .filter(price => !productAvailability(price))
    .map(({ currency, listPrice, salesStart, salesEnd }) => ({ currency, listPrice, salesStart, salesEnd }));
}

function kitPrice(value: unknown, currency: string) {
  const amount = new Money(String(value));
  if (!amount.isFinite() || amount.lt(0) || amount.dp() > precision(currency) || amount.gte('10000000000000000')) {
    throw new ValidationError('Check the kit price and currency decimal places.');
  }
  return amount;
}

async function checkProducts(tx:Prisma.TransactionClient, tenantId:string, currency:string, items:Component[]) {
  checkDocumentCurrency(currency);
  const ids=items.map(i=>i.productId);
  if (!ids.length || new Set(ids).size!==ids.length) throw new ValidationError('Select distinct kit components and set the quantity for each.');
  if (items.every(item=>item.isOptional)) throw new ValidationError('A kit needs at least one required component.');
  const products=await tx.product.findMany({where:{tenantId,isActive:true,id:{in:ids}}});
  let subtotal = new Money(0);
  for (const item of items) {
    const p=products.find(product=>product.id===item.productId);
    if (!p || productAvailability(p.customFields)) throw new ValidationError('Choose available products in the kit currency.');
    const price = p.currency===currency ? p.listPrice.toString() : publicOffers(p).find(offer=>offer.currency===currency)?.listPrice;
    if (price == null) throw new ValidationError('Choose available products in the kit currency.');
    if (item.unitPrice != null) kitPrice(item.unitPrice, currency);
    if (!item.isOptional) subtotal=subtotal.plus(kitPrice(price, currency).times(item.quantity??1));
  }
  return kitPrice(subtotal, currency).toString();
}

const IdParam = z.object({ id: z.string().trim().min(1).max(180) });

/**
 * Records a kit lifecycle event on the transactional outbox so downstream
 * consumers (CPQ cache invalidation, audit) observe kit mutations without
 * threading a Kafka producer through the catalog routes.
 */
async function emitKitEvent(
  prisma: Prisma.TransactionClient,
  tenantId: string,
  type: string,
  kitId: string,
  payload: Record<string, unknown>
): Promise<void> {
  await prisma.outboxMessage.create({
    data: {
      topic: TOPICS.QUOTES,
      key: kitId,
      // The relay reconstructs the envelope from headers, not the domain payload.
      headers: { tenantId, eventType: type, source: 'finance-service' },
      payload: { type, tenantId, occurredAt: new Date().toISOString(), ...payload } as never,
      tenantId,
      aggregateType: 'product_kit',
      aggregateId: kitId,
      eventType: type,
      status: 'PENDING',
      retryCount: 0,
    },
    }).catch((err: unknown) => {
    // A refused row is a bug in what we wrote, not a broker blip: it must
    // not be logged and forgotten, because the event then never exists.
    if (isOutboxWriteRefusal(err)) {
      throw withOutboxContext(err, { service: 'finance-service', model: 'ProductKit', eventType: type });
    }
    throw err;
  });
}

export async function registerKitsRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.get('/product-kits', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const rows = await prisma.productKit.findMany({
          where: { tenantId: jwt.tenantId, deletedAt: null },
          include: { items: { orderBy: [{sortOrder:'asc'}, {id:'asc'}] } },
          orderBy: { createdAt: 'desc' },
        });
        const productIds=[...new Set(rows.flatMap(k=>k.items.map(i=>i.productId)))];
        const products=await prisma.product.findMany({where:{tenantId:jwt.tenantId,id:{in:productIds}},
          select:{id:true,name:true,sku:true,listPrice:true,currency:true,isActive:true,customFields:true}});
        const byId=new Map(products.map(p=>[p.id,p]));
        const data=rows.map(kit=>{
          const derived = kit.allowItemOverride && kit.items.every(item=>item.unitPrice==null);
          let total = new Money(0);
          let available = true;
          const items=kit.items.map(item=>{
            const product=byId.get(item.productId);
            if (!product || !product.isActive || productAvailability(product.customFields)) {
              if (!item.isOptional) available=false;
              return {...item,product:null};
            }
            const {id,name,sku,listPrice,currency}=product;
            if (derived && !item.isOptional) {
              const price = currency === kit.currency ? listPrice : publicOffers(product).find(p=>p.currency===kit.currency)?.listPrice;
              if (price == null) available=false;
              else total=total.plus(new Money(String(price)).mul(item.quantity));
            }
            const dates = product.customFields as Record<string, unknown> | null;
            return {...item,product:{id,name,sku,listPrice,currency,customFields:{
              salesStart:dates?.salesStart, salesEnd:dates?.salesEnd, currencyPrices:publicOffers(product),
            }}};
          });
          return { ...kit, items, pricingMode: derived ? 'COMPONENTS' : 'MANAGED',
            listPrice: derived ? (available ? total.toString() : null) : kit.listPrice };
        });
        return reply.send({ success: true, data });
      });

      r.post('/product-kits', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.CREATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const result = KitSchema.safeParse(request.body);
        if (!result.success) throw new ValidationError('Check the kit name, price and component quantities.', result.error.flatten());
        const parsed=result.data;
        const row=await prisma.$transaction(async tx=>{
          kitPrice(parsed.listPrice,parsed.currency??'USD');
          const subtotal=await checkProducts(tx,jwt.tenantId,parsed.currency??'USD',parsed.items);
          const row = await tx.productKit.create({
            data: {
              tenantId: jwt.tenantId,
              name: parsed.name,
              sku: parsed.sku,
              description: parsed.description,
              currency: parsed.currency ?? 'USD',
              listPrice: parsed.allowItemOverride!==false && parsed.items.every(i=>i.unitPrice==null) ? subtotal : parsed.listPrice,
              isActive: parsed.isActive ?? true,
              allowItemOverride: parsed.allowItemOverride ?? true,
              items: {
                create: parsed.items.map((item) => ({
                  tenantId: jwt.tenantId,
                  productId: item.productId,
                  quantity: item.quantity ?? 1,
                  unitPrice: item.unitPrice ?? null,
                  isOptional: item.isOptional ?? false,
                  sortOrder: item.sortOrder ?? 0,
                })),
              },
            },
            include: { items: true },
          });
          await emitKitEvent(tx, jwt.tenantId, 'kit.created', row.id, { name: row.name });
          return row;
        });
        return reply.code(201).send({ success: true, data: row });
      });

      r.patch('/product-kits/:id', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.UPDATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { id } = IdParam.parse(request.params);
        const parsed = UpdateKitSchema.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const data = parsed.data;

        const row = await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "ProductKit" WHERE "tenantId"=${jwt.tenantId} AND id=${id} FOR UPDATE`;
          const existing=await tx.productKit.findFirst({where:{id,tenantId:jwt.tenantId,deletedAt:null},include:{items:true}});
          if (!existing) throw new NotFoundError('ProductKit',id);
          const parts = data.items ?? existing.items;
          let listPrice: string | number | undefined = data.listPrice;
          if (data.items || data.currency || data.isActive || data.listPrice != null || data.allowItemOverride != null) {
            const currency = data.currency ?? existing.currency;
            const total = await checkProducts(tx,jwt.tenantId,currency,parts);
            const managed = !(data.allowItemOverride ?? existing.allowItemOverride) || parts.some(i=>i.unitPrice!=null);
            if (managed && currency !== existing.currency && (data.listPrice == null || (!data.items && parts.some(i=>i.unitPrice!=null)))) {
              throw new ValidationError('Supply the managed kit and component prices in the new currency.');
            }
            if (managed || data.listPrice != null) kitPrice(data.listPrice ?? existing.listPrice, currency);
            if ((data.allowItemOverride ?? existing.allowItemOverride) && parts.every(i=>i.unitPrice==null)) listPrice=total;
          }
          if (data.items !== undefined) {
            await tx.productKitItem.deleteMany({ where: { tenantId: jwt.tenantId, kitId: id } });
            await tx.productKitItem.createMany({
              data: data.items.map((item) => ({
                tenantId: jwt.tenantId,
                kitId: id,
                productId: item.productId,
                quantity: item.quantity ?? 1,
                unitPrice: item.unitPrice ?? null,
                isOptional: item.isOptional ?? false,
                sortOrder: item.sortOrder ?? 0,
              })),
            });
          }
          const saved=await tx.productKit.update({
            where: { id,tenantId:jwt.tenantId,deletedAt:null },
            data: {
              name: data.name,
              sku: data.sku,
              description: data.description,
              currency: data.currency,
              listPrice,
              isActive: data.isActive,
              allowItemOverride: data.allowItemOverride,
            },
            include: { items: true },
          });
          await emitKitEvent(tx, jwt.tenantId, 'kit.updated', saved.id, { name: saved.name });
          return saved;
        });
        return reply.send({ success: true, data: row });
      });

      r.delete('/product-kits/:id', { preHandler: requirePermission(PERMISSIONS.PRODUCTS.DELETE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { id } = IdParam.parse(request.params);
        const existing = await prisma.productKit.findFirst({ where: { id, tenantId: jwt.tenantId, deletedAt: null } });
        if (!existing) throw new NotFoundError('ProductKit', id);
        // Soft-delete: quotes configured from this kit keep a resolvable
        // reference; items stay attached to the hidden kit.
        await prisma.$transaction(async tx=>{
          await tx.productKit.update({ where: { id,tenantId:jwt.tenantId,deletedAt:null }, data: { deletedAt: new Date(), isActive: false } });
          await emitKitEvent(tx, jwt.tenantId, 'kit.deleted', id, { name: existing.name });
        });
        return reply.send({ success: true, data: { id, deleted: true } });
      });
    },
    { prefix: '/api/v1' }
  );
}
