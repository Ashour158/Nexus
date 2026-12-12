/**
 * chatbot-service GraphQL writes: the tenant comes from the verified request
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
    prisma: { conversation: { create } },
    loaders: { conversationLoader: { prime: vi.fn() } },
  } as any;
  return { ctx, create };
}

describe('chatbot-service GraphQL writes require a verified tenant', () => {
  it('Mutation.createConversation refuses with no verified tenant instead of writing to a placeholder', async () => {
    const { ctx, create } = ctxFor(null);
    await expect(
      resolvers.Mutation.createConversation(undefined, { input: { channel: 'web' } }, ctx)
    ).rejects.toThrow(/Mutation\.createConversation refused: no verified tenant/);
    expect(create).not.toHaveBeenCalled();
  });

  it('stamps the verified tenant when there is one', async () => {
    const { ctx, create } = ctxFor('tenant-a');
    await resolvers.Mutation.createConversation(undefined, { input: { channel: 'web' } }, ctx);
    expect(create).toHaveBeenCalledWith({ data: { channel: 'web', tenantId: 'tenant-a' } });
  });
});
