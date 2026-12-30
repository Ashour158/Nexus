import { CreateContractSchema, CreateProductSchema, UpdateContractSchema, UpdateProductSchema } from '@nexus/validation';
import { NexusCache } from '@nexus/cache';
import { catalogView, createProductsService } from '../services/products.service.js';
import { createContractsService } from '../services/contracts.service.js';
import { commercialScope } from '../lib/order-access.js';
import { checkPermission, ForbiddenError, PERMISSIONS } from '@nexus/service-utils';
import { checkBillingCurrency } from '../lib/settlement-engine.js';
import { visibleQuoteData } from '../services/quote-visibility.js';
import { GraphQLScalarType, Kind } from 'graphql';
import { assertRateFraction } from '../lib/tax-rate.js';
import type { GraphQLContext } from './context.js';

const DateTime = new GraphQLScalarType({
  name: 'DateTime',
  serialize: (value) => (value instanceof Date ? value.toISOString() : value),
  parseValue: (value) => (typeof value === 'string' ? new Date(value) : value),
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? new Date(ast.value) : null),
});

const JSONScalar = new GraphQLScalarType({
  name: 'JSON',
  serialize: (value) => value,
  parseValue: (value) => value,
  parseLiteral: (ast) => {
    if (ast.kind === Kind.STRING) return ast.value;
    if (ast.kind === Kind.INT) return parseInt(ast.value, 10);
    if (ast.kind === Kind.FLOAT) return parseFloat(ast.value);
    if (ast.kind === Kind.BOOLEAN) return ast.value;
    if (ast.kind === Kind.NULL) return null;
    return null;
  },
});

// The GraphQL input still carries tenantId for compatibility. Only a verified
// principal can choose the write scope, including when the DB role bypasses RLS.
function createTenant(ctx: GraphQLContext, requested: unknown): string {
  if (!ctx.userId || !ctx.tenantId || (requested !== undefined && requested !== ctx.tenantId)) {
    throw new ForbiddenError();
  }
  return ctx.tenantId;
}

const catalogCache = new NexusCache();
function catalogAccess(ctx: GraphQLContext, grant: string, requested?: string) {
  const tenantId = createTenant(ctx, requested);
  const permissions = ctx.quoteViewer?.permissions ?? [];
  if (!checkPermission(permissions, grant)) throw new ForbiddenError(grant);
  return { tenantId, permissions };
}

async function readProduct(ctx: GraphQLContext, id: string) {
  const { tenantId, permissions } = catalogAccess(ctx, PERMISSIONS.PRODUCTS.READ);
  const record = await ctx.prisma.product.findFirst({ where: { tenantId, id } });
  return record ? mapRecord(catalogView(record, permissions)) : null;
}

function contractCommand(ctx: GraphQLContext, input: Record<string, unknown>, grant: string) {
  const tenantId = createTenant(ctx, input.tenantId);
  if (!checkPermission(ctx.quoteViewer?.permissions ?? [], grant)) throw new ForbiddenError(grant);
  if (input.signedById != null || input.signatureData != null) throw new Error('Use the contract signing command.');
  const data = Object.fromEntries(Object.entries(input).map(([key, value]) =>
    [key, value instanceof Date ? value.toISOString() : value]));
  return { service: createContractsService(ctx.prisma), tenantId, data };
}

function mapRecord(record: any): any {
  if (!record) return null;
  const mapped: any = {};
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (val && typeof val === 'object' && typeof val.toNumber === 'function') {
      mapped[key] = val.toNumber();
    } else {
      mapped[key] = val;
    }
  }
  return mapped;
}

async function readableQuotes(ctx: GraphQLContext) {
  const permissions = ctx.quoteViewer?.permissions ?? [];
  if (!ctx.tenantId || !ctx.userId || !checkPermission(permissions, PERMISSIONS.QUOTES.READ)) throw new ForbiddenError();
  const { owners } = await commercialScope({ tenantId: ctx.tenantId, sub: ctx.userId, permissions }, PERMISSIONS.QUOTES.READ);
  return { tenantId: ctx.tenantId, ...(owners && { ownerId: { in: owners } }) };
}

function cpqMutationDisabled(): never {
  const err = new Error('Quote mutations have moved to finance-service authority.');
  (err as Error & { extensions?: Record<string, unknown> }).extensions = {
    code: 'CPQ_MUTATION_DISABLED',
    status: 410,
    migration: 'Use finance-service RFQ/quote/DRQ/order workflow endpoints and transitionCpqEntity authority.',
  };
  throw err;
}

export const resolvers = {
  DateTime,
  JSON: JSONScalar,
  Query: {
    async products(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const { tenantId, permissions } = catalogAccess(ctx, PERMISSIONS.PRODUCTS.READ);
      const records = await ctx.prisma.product.findMany({ where: { tenantId }, take: Math.min(limit, 100), skip: offset });
      return records.map((row: Parameters<typeof catalogView>[0]) => mapRecord(catalogView(row, permissions)));
    },
    async product(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      return readProduct(ctx, id);
    },
    async priceTiers(_parent: unknown, { productId, limit = 20, offset = 0 }: { productId?: string; limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where: any = { tenantId: catalogAccess(ctx, PERMISSIONS.PRODUCTS.READ).tenantId };
      if (productId) where.productId = productId;
      const records = await ctx.prisma.priceTier.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async priceTier(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where = { id, tenantId: catalogAccess(ctx, PERMISSIONS.PRODUCTS.READ).tenantId };
      const record = await ctx.prisma.priceTier.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async promoCodes(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.promoCode.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async promoCode(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.promoCode.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async accounts(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.account.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async account(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.account.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async quotes(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = await readableQuotes(ctx);
      const records = await ctx.prisma.quote.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return visibleQuoteData(ctx.quoteViewer ?? { permissions: [], roles: [] }, records.map(mapRecord));
    },
    async quote(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where = { id, ...await readableQuotes(ctx) };
      const record = await ctx.prisma.quote.findFirst({ where });
      return record ? visibleQuoteData(ctx.quoteViewer ?? { permissions: [], roles: [] }, mapRecord(record)) : null;
    },
    async invoices(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.invoice.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async invoice(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.invoice.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async contracts(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.contract.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async contract(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.contract.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async subscriptions(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.subscription.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async subscription(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.subscription.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async payments(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.payment.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async payment(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.payment.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async currencies(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.currency.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async currency(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.currency.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async taxZones(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.taxZone.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async taxZone(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.taxZone.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
    async taxRates(_parent: unknown, { limit = 20, offset = 0 }: { limit?: number; offset?: number }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { tenantId: ctx.tenantId } : {};
      const records = await ctx.prisma.taxRate.findMany({ where, take: Math.min(limit, 100), skip: offset });
      return records.map(mapRecord);
    },
    async taxRate(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where: any = { id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.taxRate.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Mutation: {
    async createProduct(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const { tenantId, permissions } = catalogAccess(ctx, PERMISSIONS.PRODUCTS.CREATE, input.tenantId);
      const record = await createProductsService(ctx.prisma).createProduct(tenantId, CreateProductSchema.parse(input));
      await catalogCache.invalidatePattern(`products:${tenantId}:*`);
      return mapRecord(catalogView(record, permissions));
    },
    async updateProduct(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const { tenantId, permissions } = catalogAccess(ctx, PERMISSIONS.PRODUCTS.UPDATE, input.tenantId);
      const record = await createProductsService(ctx.prisma).updateProduct(tenantId, id, UpdateProductSchema.parse(input));
      await catalogCache.del(`product:${tenantId}:${id}`);
      await catalogCache.invalidatePattern(`products:${tenantId}:*`);
      return mapRecord(catalogView(record, permissions));
    },
    async deleteProduct(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const { tenantId } = catalogAccess(ctx, PERMISSIONS.PRODUCTS.DELETE);
      await createProductsService(ctx.prisma).deleteProduct(tenantId, id);
      await catalogCache.del(`product:${tenantId}:${id}`);
      await catalogCache.invalidatePattern(`products:${tenantId}:*`);
      return true;
    },
    async createPriceTier(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const { tenantId } = catalogAccess(ctx, PERMISSIONS.PRODUCTS.UPDATE, input.tenantId);
      const data = { ...input, tenantId };
      const record = await ctx.prisma.priceTier.create({ data });
      return mapRecord(record);
    },
    async updatePriceTier(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const where = { id, tenantId: catalogAccess(ctx, PERMISSIONS.PRODUCTS.UPDATE).tenantId };
      const { count } = await ctx.prisma.priceTier.updateMany({ where, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.priceTier.findFirst({ where }));
    },
    async deletePriceTier(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where = { id, tenantId: catalogAccess(ctx, PERMISSIONS.PRODUCTS.UPDATE).tenantId };
      const { count } = await ctx.prisma.priceTier.deleteMany({ where });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createPromoCode(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const data = { ...input, tenantId: createTenant(ctx, input.tenantId) };
      const record = await ctx.prisma.promoCode.create({ data });
      return mapRecord(record);
    },
    async updatePromoCode(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      const { count } = await ctx.prisma.promoCode.updateMany({ where, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.promoCode.findUnique({ where: { id } }));
    },
    async deletePromoCode(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      const { count } = await ctx.prisma.promoCode.deleteMany({ where });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createQuote(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      void input;
      void ctx;
      cpqMutationDisabled();
    },
    async updateQuote(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      void id;
      void input;
      void ctx;
      cpqMutationDisabled();
    },
    async deleteQuote(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      void id;
      void ctx;
      cpqMutationDisabled();
    },
    // Raw writes bypass invoice ownership, posting rules and the receipt ledger.
    async createInvoice() { throw new Error('Use the finance invoice commands'); },
    async updateInvoice() { throw new Error('Use the finance invoice commands'); },
    async deleteInvoice() { throw new Error('Use the finance void command'); },
    async createContract(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const { tenantId, service, data } = contractCommand(ctx, input, PERMISSIONS.CONTRACTS.CREATE);
      if (input.status && input.status !== 'DRAFT') throw new Error('Create contracts as drafts.');
      return mapRecord(await service.createContract(tenantId, CreateContractSchema.parse(data), ctx.userId!));
    },
    async updateContract(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const { tenantId, service, data } = contractCommand(ctx, input, PERMISSIONS.CONTRACTS.UPDATE);
      if (input.contractNumber != null) throw new Error('An issued contract reference cannot be changed.');
      return mapRecord(await service.updateContract(tenantId, id, UpdateContractSchema.parse(data)));
    },
    async deleteContract(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const { tenantId, service } = contractCommand(ctx, {}, PERMISSIONS.CONTRACTS.DELETE);
      await service.deleteContract(tenantId, id);
      return true;
    },
    async createSubscription(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const data = { ...input, tenantId: createTenant(ctx, input.tenantId) };
      checkBillingCurrency(data.currency ?? 'USD');
      if (!checkPermission(ctx.quoteViewer?.permissions ?? [], PERMISSIONS.INVOICES.UPDATE)) throw new ForbiddenError();
      if (input.contractId != null) throw new Error('Use the contract amendment command.');
      const record = await ctx.prisma.subscription.create({ data });
      return mapRecord(record);
    },
    async updateSubscription(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const tenantId = createTenant(ctx, undefined);
      if (!checkPermission(ctx.quoteViewer?.permissions ?? [], PERMISSIONS.INVOICES.UPDATE)) throw new ForbiddenError();
      const where = { id, tenantId, contractId: null };
      if (input.contractId != null) throw new Error('Use the contract amendment command.');
      if (input.currency !== undefined) checkBillingCurrency(input.currency);
      const { count } = await ctx.prisma.subscription.updateMany({ where, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.subscription.findUnique({ where: { id } }));
    },
    async deleteSubscription(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const tenantId = createTenant(ctx, undefined);
      if (!checkPermission(ctx.quoteViewer?.permissions ?? [], PERMISSIONS.INVOICES.UPDATE)) throw new ForbiddenError();
      const where = { id, tenantId, contractId: null };
      const { count } = await ctx.prisma.subscription.deleteMany({ where });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    // Receipts must lock their invoice, reconcile balances and emit an auditable posting.
    async createPayment() { throw new Error('Use the finance receipt ledger'); },
    async updatePayment() { throw new Error('Use the finance receipt ledger'); },
    async deletePayment() { throw new Error('Use the finance receipt ledger'); },
    async createCurrency(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const data = { ...input, tenantId: createTenant(ctx, input.tenantId) };
      const record = await ctx.prisma.currency.create({ data });
      return mapRecord(record);
    },
    async updateCurrency(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      const { count } = await ctx.prisma.currency.updateMany({ where, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.currency.findUnique({ where: { id } }));
    },
    async deleteCurrency(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      const { count } = await ctx.prisma.currency.deleteMany({ where });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createTaxZone(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      const data = { ...input, tenantId: createTenant(ctx, input.tenantId) };
      if (typeof input.country !== 'string' || !/^[a-z]{2}$/i.test(input.country)) throw new Error('VAT country is required');
      data.country = input.country.toUpperCase();
      const record = await ctx.prisma.taxZone.create({ data });
      return mapRecord(record);
    },
    async updateTaxZone(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      if (input.country !== undefined && (typeof input.country !== 'string' || !/^[a-z]{2}$/i.test(input.country))) {
        throw new Error('VAT country is required');
      }
      const { count } = await ctx.prisma.taxZone.updateMany({ where, data: { ...input, country: input.country?.toUpperCase() } });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.taxZone.findUnique({ where: { id } }));
    },
    async deleteTaxZone(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      const { count } = await ctx.prisma.taxZone.deleteMany({ where });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
    async createTaxRate(_parent: unknown, { input }: { input: any }, ctx: GraphQLContext) {
      assertRateFraction(input.rate);
      const data = { ...input, tenantId: createTenant(ctx, input.tenantId) };
      const record = await ctx.prisma.taxRate.create({ data });
      return mapRecord(record);
    },
    async updateTaxRate(_parent: unknown, { id, input }: { id: string; input: any }, ctx: GraphQLContext) {
      if (input.rate !== undefined && input.rate !== null) assertRateFraction(input.rate);
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      const { count } = await ctx.prisma.taxRate.updateMany({ where, data: input });
      if (count === 0) throw new Error('NOT_FOUND');
      return mapRecord(await ctx.prisma.taxRate.findUnique({ where: { id } }));
    },
    async deleteTaxRate(_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) {
      const where = ctx.tenantId ? { id, tenantId: ctx.tenantId } : { id };
      const { count } = await ctx.prisma.taxRate.deleteMany({ where });
      if (count === 0) throw new Error('NOT_FOUND');
      return true;
    },
  },
  Product: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      return readProduct(ctx, reference.id);
    },
  },
  PriceTier: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where = { id: reference.id, tenantId: catalogAccess(ctx, PERMISSIONS.PRODUCTS.READ).tenantId };
      const record = await ctx.prisma.priceTier.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  PromoCode: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.promoCode.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Account: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.account.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Quote: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where = { id: reference.id, ...await readableQuotes(ctx) };
      const record = await ctx.prisma.quote.findFirst({ where });
      return record ? visibleQuoteData(ctx.quoteViewer ?? { permissions: [], roles: [] }, mapRecord(record)) : null;
    },
  },
  Invoice: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.invoice.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Contract: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.contract.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Subscription: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.subscription.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Payment: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.payment.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  Currency: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.currency.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  TaxZone: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.taxZone.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
  TaxRate: {
    async __resolveReference(reference: { id: string }, ctx: GraphQLContext) {
      const where: any = { id: reference.id };
      if (ctx.tenantId) where.tenantId = ctx.tenantId;
      const record = await ctx.prisma.taxRate.findFirst({ where });
      return record ? mapRecord(record) : null;
    },
  },
};
