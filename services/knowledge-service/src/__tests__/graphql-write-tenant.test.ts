/**
 * knowledge-service GraphQL writes: the tenant comes from the verified request
 * context, and a write with none is refused. See the document-service test for
 * the same shape and the same reason.
 *
 * What it does not cover: whether a row stamped "default" already exists in any
 * deployed database. That is a data question, not a code one.
 */
import { describe, expect, it, vi } from 'vitest';
import { resolvers } from '../graphql/resolvers.js';

function ctxFor(tenantId: string | null) {
  const create = vi.fn(async ({ data }: any) => ({ id: 'row-1', ...data }));
  const ctx = {
    tenantId,
    userId: 'user-1',
    editorial: true,
    prisma: { kbCategory: { create }, kbArticle: { create } },
    loaders: {
      categoryLoader: { prime: vi.fn() },
      articleLoader: { prime: vi.fn() },
    },
  } as any;
  return { ctx, create };
}

describe('knowledge-service GraphQL writes require a verified tenant', () => {
  it('Mutation.createKbCategory refuses with no verified tenant instead of writing to a placeholder', async () => {
    const { ctx, create } = ctxFor(null);
    await expect(
      resolvers.Mutation.createKbCategory(undefined, { input: { name: 'Cat' } }, ctx)
    ).rejects.toThrow(/Mutation\.createKbCategory refused: no verified tenant/);
    expect(create).not.toHaveBeenCalled();
  });

  it('Mutation.createKbArticle refuses with no verified tenant instead of writing to a placeholder', async () => {
    const { ctx, create } = ctxFor(null);
    await expect(
      resolvers.Mutation.createKbArticle(undefined, { input: { title: 'Art' } }, ctx)
    ).rejects.toThrow(/Mutation\.createKbArticle refused: no verified tenant/);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses writer mutations from a reader', async () => {
    const { ctx, create } = ctxFor('tenant-a');
    ctx.editorial = false;
    await expect(resolvers.Mutation.createKbArticle(undefined, {input:{ title:'Reader draft' }}, ctx)).rejects.toThrow('management');
    expect(create).not.toHaveBeenCalled();
  });

  it('stamps the verified tenant when there is one', async () => {
    const { ctx, create } = ctxFor('tenant-a');
    await resolvers.Mutation.createKbCategory(undefined, { input: { name: 'Cat' } }, ctx);
    expect(create).toHaveBeenCalledWith({ data: { name: 'Cat', tenantId: 'tenant-a' } });
  });
});
