import { describe, expect, it, vi } from 'vitest';
import { resolvers } from './resolvers.js';

function makeContext() {
  return {
    tenantId: 'tenant_1',
    userId: 'user_1',
    prisma: {
      quote: {
        create: vi.fn(),
        updateMany: vi.fn(),
        deleteMany: vi.fn(),
      },
    },
  };
}

describe('finance GraphQL CPQ authority', () => {
  it('rejects direct standalone quote creation through GraphQL', async () => {
    const ctx = makeContext();

    await expect(
      resolvers.Mutation.createQuote(null, { input: { name: 'Unsafe quote' } }, ctx as never)
    ).rejects.toMatchObject({
      message: 'Quote mutations have moved to finance-service authority.',
      extensions: expect.objectContaining({ code: 'CPQ_MUTATION_DISABLED', status: 410 }),
    });

    expect(ctx.prisma.quote.create).not.toHaveBeenCalled();
  });

  it('rejects direct quote updates through GraphQL', async () => {
    const ctx = makeContext();

    await expect(
      resolvers.Mutation.updateQuote(null, { id: 'quote_1', input: { status: 'APPROVED' } }, ctx as never)
    ).rejects.toMatchObject({
      message: 'Quote mutations have moved to finance-service authority.',
      extensions: expect.objectContaining({ code: 'CPQ_MUTATION_DISABLED', status: 410 }),
    });

    expect(ctx.prisma.quote.updateMany).not.toHaveBeenCalled();
  });

  it('rejects direct quote deletion through GraphQL', async () => {
    const ctx = makeContext();

    await expect(
      resolvers.Mutation.deleteQuote(null, { id: 'quote_1' }, ctx as never)
    ).rejects.toMatchObject({
      message: 'Quote mutations have moved to finance-service authority.',
      extensions: expect.objectContaining({ code: 'CPQ_MUTATION_DISABLED', status: 410 }),
    });

    expect(ctx.prisma.quote.deleteMany).not.toHaveBeenCalled();
  });
});

describe('quote margin visibility', () => {
  it('redacts sensitive values in direct and federated reads', async () => {
    const row = { id: 'q', marginTotal: 44, pricingBreakdown: { marginTotal: 44, tax: 2 } };
    const findFirst = vi.fn().mockResolvedValue(row);
    const ctx = { tenantId: 'tenant', userId: 'seller', quoteViewer: { permissions: ['quotes:read', 'deals:read:own'] },
      prisma: { quote: { findFirst } } };
    const expected = { id: 'q', pricingBreakdown: { tax: 2 } };
    expect(await resolvers.Query.quote(null, { id: 'q' }, ctx as never)).toEqual(expected);
    expect(await resolvers.Quote.__resolveReference({ id: 'q' }, ctx as never)).toEqual(expected);
    for (const [query] of findFirst.mock.calls) {
      expect(query.where).toEqual({ tenantId: 'tenant', id: 'q', ownerId: { in: ['seller'] } });
    }
    await expect(resolvers.Query.quote(null, { id: 'q' }, { ...ctx, userId: null } as never)).rejects.toThrow();
  });
});
