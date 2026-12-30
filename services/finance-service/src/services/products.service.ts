import { catalogPrices, productAvailability, validatePrimaryPrice } from './product-window.js';
import type { PaginatedResult } from '@nexus/shared-types';
import { checkPermission, ConflictError, NotFoundError, PERMISSIONS } from '@nexus/service-utils';
import type {
  CreateProductInput,
  ProductListQuery,
  UpdateProductInput,
} from '@nexus/validation';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { Product } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';

export type ProductWithTiers = Prisma.ProductGetPayload<{ include: { priceTiers: true } }>;

// Apply the same projection after cache lookup and on federated reads.
export function catalogView(product: Product, permissions: string[]) {
  if (checkPermission(permissions, PERMISSIONS.PRODUCTS.UPDATE)) return product;
  const fields = product.customFields;
  const prices = fields && typeof fields === 'object' && !Array.isArray(fields) ? fields.currencyPrices : undefined;
  const pricingRules = Array.isArray(product.pricingRules) ? product.pricingRules.filter(rule =>
    rule && typeof rule === 'object' && !Array.isArray(rule) && rule.type !== 'FLOOR') : [];
  const visible = { ...product, cost: null, pricingRules };
  if (!Array.isArray(prices) || !fields || typeof fields !== 'object' || Array.isArray(fields)) return visible;
  return { ...visible, customFields: { ...fields, currencyPrices: prices.flatMap(row =>
    row && typeof row === 'object' && !Array.isArray(row) ? [{
      currency: row.currency, listPrice: row.listPrice, salesStart: row.salesStart, salesEnd: row.salesEnd,
    }] : []) } };
}

type ProductListFilters = Omit<
  ProductListQuery,
  'page' | 'limit' | 'sortBy' | 'sortDir' | 'cursor'
>;

interface ListPagination {
  page: number;
  limit: number;
  sortBy?: string;
  sortDir: 'asc' | 'desc';
}

function buildWhere(
  tenantId: string,
  filters: ProductListFilters
): Prisma.ProductWhereInput {
  const where: Prisma.ProductWhereInput = { tenantId };
  if (filters.type) where.type = filters.type;
  if (filters.isActive !== undefined) where.isActive = filters.isActive;
  if (filters.search?.trim()) {
    const q = filters.search.trim();
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { nameAr: { contains: q, mode: 'insensitive' } },
      { sku: { contains: q, mode: 'insensitive' } },
      { description: { contains: q, mode: 'insensitive' } },
      { descriptionAr: { contains: q, mode: 'insensitive' } },
    ];
  }
  return where;
}

function resolveSortField(
  sortBy: string | undefined
): keyof Prisma.ProductOrderByWithRelationInput {
  const allowed = new Set(['createdAt', 'updatedAt', 'name', 'listPrice', 'sku']);
  return (
    (sortBy && allowed.has(sortBy) ? sortBy : 'createdAt') as keyof Prisma.ProductOrderByWithRelationInput
  );
}

export function createProductsService(prisma: FinancePrisma) {
  async function loadOrThrow(tenantId: string, id: string): Promise<ProductWithTiers> {
    const row = await prisma.product.findFirst({
      where: { id, tenantId },
      include: { priceTiers: true },
    });
    if (!row) throw new NotFoundError('Product', id);
    return row;
  }

  return {
    async listProducts(
      tenantId: string,
      filters: ProductListFilters,
      pagination: ListPagination
    ): Promise<PaginatedResult<ProductWithTiers>> {
      const where = buildWhere(tenantId, filters);
      const sortField = resolveSortField(pagination.sortBy);
      const orderBy: Prisma.ProductOrderByWithRelationInput = {
        [sortField]: pagination.sortDir,
      };
      const [total, rows] = await Promise.all([
        prisma.product.count({ where }),
        prisma.product.findMany({
          where,
          include: { priceTiers: true },
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
          orderBy,
        }),
      ]);
      return toPaginatedResult(rows, total, pagination.page, pagination.limit);
    },

    async getProductById(tenantId: string, id: string): Promise<ProductWithTiers> {
      return loadOrThrow(tenantId, id);
    },

    async createProduct(
      tenantId: string,
      data: CreateProductInput
    ): Promise<ProductWithTiers> {
      productAvailability(data.customFields);
      validatePrimaryPrice(data.currency, data.listPrice, data.cost, data.pricingRules);
      catalogPrices(data.customFields, data.currency);
      const existing = await prisma.product.findFirst({
        where: { tenantId, sku: data.sku },
      });
      if (existing) throw new ConflictError('Product', 'sku');

      return prisma.product.create({
        data: {
          tenantId,
          sku: data.sku,
          name: data.name,
          nameAr: data.nameAr ?? null,
          description: data.description ?? null,
          descriptionAr: data.descriptionAr ?? null,
          unitAr: data.unitAr ?? null,
          type: data.type,
          category: data.category ?? null,
          currency: data.currency,
          listPrice: new Prisma.Decimal(data.listPrice),
          cost: data.cost !== undefined ? new Prisma.Decimal(data.cost) : null,
          billingType: data.billingType,
          billingPeriod: data.billingPeriod ?? null,
          taxable: data.taxable,
          taxCode: data.taxCode ?? null,
          isActive: data.isActive,
          pricingRules: data.pricingRules as unknown as Prisma.InputJsonValue,
          customFields: data.customFields as Prisma.InputJsonValue,
          priceTiers: {
            create: data.priceTiers.map((t) => ({
              tenantId,
              name: t.name,
              minQty: t.minQty,
              maxQty: t.maxQty ?? null,
              unitPrice: new Prisma.Decimal(t.unitPrice),
            })),
          },
        },
        include: { priceTiers: true },
      });
    },

    async updateProduct(
      tenantId: string,
      id: string,
      data: UpdateProductInput
    ): Promise<ProductWithTiers> {
      productAvailability(data.customFields);
      const existing = await loadOrThrow(tenantId, id);
      if (data.currency !== undefined || data.listPrice !== undefined || data.cost !== undefined || data.pricingRules !== undefined) {
        validatePrimaryPrice(data.currency ?? existing.currency, data.listPrice ?? Number(existing.listPrice),
          data.cost ?? (existing.cost == null ? null : Number(existing.cost)), data.pricingRules ?? existing.pricingRules);
      }
      const stored = existing.customFields && typeof existing.customFields === 'object' && !Array.isArray(existing.customFields)
        ? existing.customFields : {};
      // A metadata-only import must not remove currency prices. An explicit
      // empty list is how the product editor retires all secondary prices.
      const fields = data.customFields === undefined ? undefined : { ...stored, ...data.customFields };
      catalogPrices(fields ?? stored, data.currency ?? existing.currency);
      if (data.sku) {
        const dup = await prisma.product.findFirst({
          where: { tenantId, sku: data.sku, NOT: { id } },
        });
        if (dup) throw new ConflictError('Product', 'sku');
      }
      const update: Prisma.ProductUpdateInput = {};
      if (data.sku !== undefined) update.sku = data.sku;
      if (data.name !== undefined) update.name = data.name;
      if (data.nameAr !== undefined) update.nameAr = data.nameAr;
      if (data.description !== undefined) update.description = data.description;
      if (data.descriptionAr !== undefined) update.descriptionAr = data.descriptionAr;
      if (data.unitAr !== undefined) update.unitAr = data.unitAr;
      if (data.type !== undefined) update.type = data.type;
      if (data.category !== undefined) update.category = data.category;
      if (data.currency !== undefined) update.currency = data.currency;
      if (data.listPrice !== undefined) {
        update.listPrice = new Prisma.Decimal(data.listPrice);
      }
      if (data.cost !== undefined) {
        update.cost = data.cost === null ? null : new Prisma.Decimal(data.cost);
      }
      if (data.billingType !== undefined) update.billingType = data.billingType;
      if (data.billingPeriod !== undefined) update.billingPeriod = data.billingPeriod;
      if (data.taxable !== undefined) update.taxable = data.taxable;
      if (data.taxCode !== undefined) update.taxCode = data.taxCode;
      if (data.isActive !== undefined) update.isActive = data.isActive;
      if (data.pricingRules !== undefined) {
        update.pricingRules = data.pricingRules as unknown as Prisma.InputJsonValue;
      }
      if (fields !== undefined) {
        productAvailability(fields);
        update.customFields = fields as Prisma.InputJsonValue;
      }

      const priceTiers = data.priceTiers;
      if (priceTiers !== undefined) {
        // Callback form: on the tenant-scoped client an array of delegate calls
        // commits each element before the batch is rejected, so it is not one
        // transaction at all (A10). The rows are created one by one rather than
        // with createMany so the statements are the same statements as before.
        await prisma.$transaction(async (tx) => {
          await tx.product.update({ where: { id, tenantId }, data: update });
          await tx.priceTier.deleteMany({ where: { tenantId, productId: id } });
          for (const t of priceTiers) {
            await tx.priceTier.create({
              data: {
                tenantId,
                productId: id,
                name: t.name,
                minQty: t.minQty,
                maxQty: t.maxQty ?? null,
                unitPrice: new Prisma.Decimal(t.unitPrice),
              },
            });
          }
        });
      } else {
        await prisma.product.update({ where: { id, tenantId }, data: update });
      }

      return loadOrThrow(tenantId, id);
    },

    /** Soft-deletes by setting `isActive=false`. */
    async deleteProduct(tenantId: string, id: string): Promise<void> {
      await loadOrThrow(tenantId, id);
      await prisma.product.update({ where: { id, tenantId }, data: { isActive: false } });
    },

    async listActiveProducts(tenantId: string): Promise<Product[]> {
      return prisma.product.findMany({
        where: { tenantId, isActive: true },
        orderBy: { name: 'asc' },
      });
    },
  };
}

export type ProductsService = ReturnType<typeof createProductsService>;
