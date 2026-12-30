import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import { releaseCancelledQuote, handleApprovalApproved, handleApprovalRejected } from './approval.consumer.js';

describe('finance approval consumer', () => {
  it('releases only the pending revision bound to the cancelled request', async () => {
    const quote = { id:'q', version:3, pricingBreakdown:{approvalRequestId:'req', approvalVersion:3},
      discountAmount:0,total:500,taxAmount:0,subtotal:500 };
    const tx = {quote:{findFirst:vi.fn(async()=>quote),update:vi.fn(async()=>({...quote,status:'DRAFT',version:4}))},
      quoteRevision:{create:vi.fn()}};
    const db = {$transaction:(fn:(t:typeof tx)=>unknown)=>fn(tx)};
    const cancel=(requestId:string)=>releaseCancelledQuote(db as never,{tenantId:'t',
      payload:{module:'quote',recordId:'q',requestId,actorId:'seller'}});
    await cancel('stale');
    expect(tx.quote.update).not.toHaveBeenCalled();
    await cancel('req');
    expect(tx.quote.update).toHaveBeenCalledWith(expect.objectContaining({
      where:{tenantId:'t',id:'q',status:'PENDING_APPROVAL',version:3},
      data:expect.objectContaining({status:'DRAFT',approvalRequired:true}),
    }));
    expect(tx.quoteRevision.create).toHaveBeenCalledOnce();
  });

  it('routes approved DRQ callbacks through CPQ transition authority', async () => {
    const quote = {
      id: 'quote_1',
      tenantId: 'tenant_1',
      ownerId: 'rep_1',
      quoteNumber: 'QUO-2026-00001',
      status: 'PENDING_APPROVAL',
      approvalStatus: 'PENDING',
      version: 1,
      pricingBreakdown: { discountRequestId: 'drq_1' },
      currency: 'EGP',
      lineItems: [{ productId: 'prod_1', productName: 'Widget', quantity: 1, listPrice: 100, taxPercent: 0 }],
      subtotal: new Prisma.Decimal(100),
      discountAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
    };
    const tx = {
      discountRequest: {
        update: vi.fn(async ({ data }) => ({ id: 'drq_1', ...data })),
      },
      quote: {
        update: vi.fn(async ({ data }) => ({ ...quote, ...data })),
      },
      quoteLine: { deleteMany: vi.fn(), createMany: vi.fn() },
      quoteRevision: {
        create: vi.fn(async ({ data }) => ({ id: 'rev_2', ...data })),
      },
    };
    const prisma = {
      discountRequest: {
        findFirst: vi.fn(async () => ({
          id: 'drq_1',
          quoteId: 'quote_1',
          status: 'PENDING',
          requestedById: 'rep_1',
          approvalRequestId: 'approval_1',
          requestedDiscountPercent: new Prisma.Decimal(15),
          requestedDiscountAmount: new Prisma.Decimal(15),
          customFields: { quoteRevisionId: 'rev_1' },
        })),
      },
      quote: { findFirst: vi.fn(async () => quote) },
      product: { findMany: vi.fn(async () => [{
        id: 'prod_1', currency: 'USD', cost: new Prisma.Decimal(1),
        customFields: { currencyPrices: [{ currency: 'EGP', cost: 30, listPrice: 100, floor: 75 }] },
      }]) },
      vendorProduct: { findMany: vi.fn(async () => []) },
      paymentSchedule: { findFirst: vi.fn(async () => null) },
      quoteApprovalTier: { findMany: vi.fn(async () => []) },
      approvalMatrixRule: { findMany: vi.fn(async () => []) },
      quoteRevision: {
        findFirst: vi.fn(async () => ({ id: 'rev_1', quoteId: 'quote_1', version: 1, status: 'PENDING_APPROVAL' })),
      },
      quoteESignEnvelope: {
        findFirst: vi.fn(async () => null),
      },
      outboxMessage: {
        create: vi.fn(async ({ data }) => ({ id: 'outbox_1', ...data })),
      },
      $transaction: vi.fn(async (fn) => fn(tx)),
    };
    const producer = {
      publish: vi.fn(async () => undefined),
    };
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    await handleApprovalApproved(prisma as never, log, {
      tenantId: 'tenant_1',
      payload: {
        module: 'quote.discount_request',
        recordId: 'drq_1',
        requestId: 'approval_1',
        entityId: 'quote_1',
        approvedById: 'mgr_1',
      },
    }, producer as never);

    expect(tx.discountRequest.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'drq_1', tenantId: 'tenant_1', status: 'PENDING', approvalRequestId: 'approval_1' },
      data: expect.objectContaining({ status: 'APPROVED', approvedById: 'mgr_1' }),
    }));
    expect(tx.quote.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'quote_1', tenantId: 'tenant_1', version: 1, status: 'PENDING_APPROVAL' },
      data: expect.objectContaining({
        status: 'DRAFT',
        version: 2,
        total: '85.00',
        marginTotal: 55,
        pricingBreakdown: expect.objectContaining({ appliedDiscountRequestId: 'drq_1', discountRequestId: null }),
      }),
    }));
    expect(tx.quoteRevision.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        tenantId: 'tenant_1',
        quoteId: 'quote_1',
        version: 2,
        reason: 'discount_request.approved',
        createdById: 'mgr_1',
      }),
    }));
    expect(prisma.outboxMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: 'quote.revision_created',
          status: 'PENDING',
        }),
      })
    );
    expect(producer.publish).not.toHaveBeenCalled();
  });

  it('ignores discount decisions without the approval request ID', async () => {
    const prisma = {
      discountRequest: { findFirst: vi.fn(async () => ({ id: 'drq_1', quoteId: 'quote_1' })) },
      quote: { findFirst: vi.fn() },
      $transaction: vi.fn(),
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await handleApprovalApproved(prisma as never, log, {
      tenantId: 'tenant_1',
      payload: { module: 'quote.discount_request', recordId: 'drq_1', approvedById: 'mgr_1' },
    });

    expect(prisma.quote.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('routes rejected quote callbacks through CPQ transition authority', async () => {
    const prisma = {
      quote: {
        findFirst: vi.fn(async () => ({
          id: 'quote_1',
          tenantId: 'tenant_1',
          quoteNumber: 'QUO-2026-00001',
          status: 'PENDING_APPROVAL',
          approvalStatus: 'PENDING',
          version: 1,
          ownerId: 'rep_1',
          pricingBreakdown: { approvalRequestId: 'approval_1', approvalVersion: 1 },
          total: new Prisma.Decimal(100),
        })),
        update: vi.fn(async ({ where, data }) => ({ id: where.id, ...data })),
      },
      quoteRevision: {
        create: vi.fn(async ({ data }) => ({ id: 'rev_2', ...data })),
      },
      outboxMessage: {
        create: vi.fn(async ({ data }) => ({ id: 'outbox_1', ...data })),
      },
    };
    const producer = { publish: vi.fn(async () => undefined) };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await handleApprovalRejected(prisma as never, log, {
      tenantId: 'tenant_1',
      payload: {
        entityType: 'quote',
        entityId: 'quote_1',
        module: 'quote',
        recordId: 'quote_1',
        requestId: 'approval_1',
        rejectedById: 'mgr_1',
        comment: 'Pricing rejected',
      },
    }, producer as never);

    expect(prisma.quote.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'quote_1', tenantId: 'tenant_1', status: 'PENDING_APPROVAL', version: 1 },
      data: expect.objectContaining({
        status: 'REJECTED',
        approvalStatus: 'REJECTED',
        rejectionReason: 'Pricing rejected',
        version: { increment: 1 },
      }),
    }));
    expect(prisma.outboxMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: 'quote.rejected',
          status: 'PENDING',
        }),
      })
    );
    expect(producer.publish).not.toHaveBeenCalled();
  });
});
