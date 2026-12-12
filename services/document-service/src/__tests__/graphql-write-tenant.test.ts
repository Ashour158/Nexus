/**
 * document-service GraphQL writes: the tenant comes from the verified request
 * context, and a write with none is refused.
 *
 * Before this, both create mutations stamped `ctx.tenantId ?? 'default'`, so a
 * request with no verified tenant created rows inside a tenant named "default".
 * The Prisma tenant extension overwrote the column before it reached the
 * database, which is why nothing noticed; the placeholder becomes a real row the
 * moment the client is swapped for the tenant-scoped one, which injects nothing
 * into `data`.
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
    prisma: { document: { create }, folder: { create } },
    loaders: {
      documentLoader: { prime: vi.fn() },
      folderLoader: { prime: vi.fn() },
    },
  } as any;
  return { ctx, create };
}

describe('document-service GraphQL writes require a verified tenant', () => {
  it('Mutation.createDocument refuses with no verified tenant instead of writing to a placeholder', async () => {
    const { ctx, create } = ctxFor(null);
    await expect(
      resolvers.Mutation.createDocument(undefined, { input: { title: 'Doc' } }, ctx)
    ).rejects.toThrow(/Mutation\.createDocument refused: no verified tenant/);
    expect(create).not.toHaveBeenCalled();
  });

  it('Mutation.createFolder refuses with no verified tenant instead of writing to a placeholder', async () => {
    const { ctx, create } = ctxFor(null);
    await expect(
      resolvers.Mutation.createFolder(undefined, { input: { name: 'Folder' } }, ctx)
    ).rejects.toThrow(/Mutation\.createFolder refused: no verified tenant/);
    expect(create).not.toHaveBeenCalled();
  });

  it('stamps the verified tenant when there is one', async () => {
    const { ctx, create } = ctxFor('tenant-a');
    const row = await resolvers.Mutation.createDocument(undefined, { input: { title: 'Doc' } }, ctx);
    expect(create).toHaveBeenCalledWith({ data: { title: 'Doc', tenantId: 'tenant-a' } });
    expect(row.tenantId).toBe('tenant-a');
  });
});
