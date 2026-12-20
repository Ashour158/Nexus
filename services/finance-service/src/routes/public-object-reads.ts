import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { runInTenantScope, verifyInternalServiceToken, NexusError } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';

type Page = {
  where: { tenantId: string; id?: string | { gt: string } };
  take: number;
  orderBy: { id: 'asc' };
};

const query = z.object({
  limit: z.coerce.number().int().min(1).max(201).default(26),
  afterId: z.string().min(1).max(200).optional(),
}).strict();

/** Closed projections. Never return an unrestricted ORM model through the integration gateway. */
export async function registerPublicObjectReads(app: FastifyInstance, prisma: FinancePrisma) {
  const resources = {
    products: (args: Page) => prisma.product.findMany({
      ...args, where: { isActive: true, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        sku: true, name: true, nameAr: true, currency: true, listPrice: true, taxable: true, taxCode: true },
    }),
    quotes: (args: Page) => prisma.quote.findMany({
      ...args, where: { archivedAt: null, ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        accountId: true, contactId: true, dealId: true, ownerId: true, name: true, quoteNumber: true, status: true, currency: true, subtotal: true, discountAmount: true, taxAmount: true, total: true, version: true, validUntil: true, sentAt: true },
    }),
    orders: (args: Page) => prisma.salesOrder.findMany({
      ...args, where: { ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        accountId: true, contactId: true, dealId: true, quoteId: true, ownerId: true, name: true, orderNumber: true, status: true, currency: true, subtotal: true, discountAmount: true, taxAmount: true, total: true, orderedAt: true },
    }),
    invoices: (args: Page) => prisma.invoice.findMany({
      ...args, where: { ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        accountId: true, orderId: true, quoteId: true, invoiceNumber: true, status: true, currency: true, subtotal: true, discountAmount: true, taxAmount: true, total: true, dueDate: true, creditedAmount: true, paidAmount: true, paidAt: true },
    }),
    payments: (args: Page) => prisma.payment.findMany({
      ...args, where: { ...args.where },
      select: { id: true, createdAt: true, updatedAt: true,
        invoiceId: true, status: true, method: true, currency: true, amount: true, reference: true, paidAt: true },
    }),
  };
  const params = z.object({ id: z.string().min(1).max(200) });
  const handle = async (req: FastifyRequest, resource: keyof typeof resources, id?: string) => {
    if (!verifyInternalServiceToken(req.headers['x-service-token'])) throw new NexusError('UNAUTHORIZED', 'Invalid service token', 401);
    const tenantId = req.headers['x-tenant-id'];
    if (typeof tenantId !== 'string' || !tenantId.trim()) throw new NexusError('BAD_REQUEST', 'Tenant required', 400);
    const { limit, afterId } = query.parse(req.query);
    const rows = await runInTenantScope({ tenantId }, async (): Promise<unknown[]> => resources[resource]({
      where: { tenantId, ...(id ? { id } : afterId ? { id: { gt: afterId } } : {}) },
      take: id ? 1 : limit, orderBy: { id: 'asc' },
    }));
    if (id && !rows.length) throw new NexusError('NOT_FOUND', 'Record not found', 404);
    return { success: true, data: id ? rows[0] : rows };
  };

  app.get('/api/v1/internal/public/objects/products', async req => handle(req, 'products'));
  app.get('/api/v1/internal/public/objects/products/:id', async req => handle(req, 'products', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/quotes', async req => handle(req, 'quotes'));
  app.get('/api/v1/internal/public/objects/quotes/:id', async req => handle(req, 'quotes', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/orders', async req => handle(req, 'orders'));
  app.get('/api/v1/internal/public/objects/orders/:id', async req => handle(req, 'orders', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/invoices', async req => handle(req, 'invoices'));
  app.get('/api/v1/internal/public/objects/invoices/:id', async req => handle(req, 'invoices', params.parse(req.params).id));
  app.get('/api/v1/internal/public/objects/payments', async req => handle(req, 'payments'));
  app.get('/api/v1/internal/public/objects/payments/:id', async req => handle(req, 'payments', params.parse(req.params).id));
}
