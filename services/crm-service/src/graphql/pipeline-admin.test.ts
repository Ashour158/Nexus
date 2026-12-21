import { expect, it, vi } from 'vitest';
import { resolvers } from './resolvers.js';
import type { GraphQLContext } from './context.js';

it('applies the super administrator gate to all six GraphQL pipeline and stage writes', async () => {
  const ctx = { tenantId: 'tenant', jwt: { tenantId: 'tenant', roles: ['ADMIN'], permissions: ['*'] } } as GraphQLContext;
  for (const name of ['createPipeline', 'updatePipeline', 'deletePipeline', 'createStage', 'updateStage', 'deleteStage'] as const) {
    await expect(resolvers.Mutation[name](null, { id: 'record', input: {} }, ctx)).rejects.toMatchObject({
      extensions: { code: 'FORBIDDEN' },
    });
  }
});

it('retains a verified super administrator’s tenant on create', async () => {
  const create = vi.fn().mockResolvedValue({ id: 'pipeline' });
  const ctx = { tenantId: 'tenant', jwt: { tenantId: 'tenant', roles: ['SUPER_ADMIN'], permissions: ['*'] },
    prisma: { pipeline: { create } } } as unknown as GraphQLContext;
  await resolvers.Mutation.createPipeline(null, { input: { name: 'Sales' } }, ctx);
  expect(create).toHaveBeenCalledWith({ data: { name: 'Sales', tenantId: 'tenant' } });
});
