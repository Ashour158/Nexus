/**
 * cadence-service: CadenceStep and StepExecution are filtered through their parent,
 * and a request with no verified tenant is refused.
 *
 * Both models carry no tenantId column and are this service's two skipModels
 * entries, so the Prisma tenant extension returns their calls untouched. Before
 * this, `cadenceSteps` was a top-level findMany with no where at all and
 * `cadenceStep` was a findUnique by id: every tenant's rows, to any caller.
 *
 * What it does not cover: the database policies, which are installed by the
 * migration in this PR but stay inert until the service binds
 * app.current_tenant_id in its transaction (the conversion, moved up next).
 */
import { describe, expect, it, vi } from 'vitest';
import { buildContext, VERIFIED_TENANT_HEADER } from '../graphql/context.js';
import { resolvers } from '../graphql/resolvers.js';

function ctxFor(tenantId: string | null) {
  const cadenceStep = {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(async () => ({ id: 'step-1' })),
    create: vi.fn(async ({ data }: any) => ({ id: 'step-1', ...data })),
    update: vi.fn(async ({ data }: any) => ({ id: 'step-1', ...data })),
    delete: vi.fn(async () => ({ id: 'step-1' })),
  };
  const stepExecution = {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(async () => ({ id: 'exec-1' })),
    create: vi.fn(async ({ data }: any) => ({ id: 'exec-1', ...data })),
    update: vi.fn(async ({ data }: any) => ({ id: 'exec-1', ...data })),
    delete: vi.fn(async () => ({ id: 'exec-1' })),
  };
  const cadenceTemplate = { findFirst: vi.fn(async () => ({ id: 'cad-1', tenantId: 'tenant-a' })) };
  const cadenceEnrollment = { findFirst: vi.fn(async () => ({ id: 'enr-1', tenantId: 'tenant-a' })) };
  return {
    ctx: { tenantId, userId: 'user-1', prisma: { cadenceStep, stepExecution, cadenceTemplate, cadenceEnrollment } } as any,
    cadenceStep,
    stepExecution,
    cadenceTemplate,
  };
}

describe('cadence-service child models', () => {
  it('filters the cadenceSteps list through the template tenant', async () => {
    const { ctx, cadenceStep } = ctxFor('tenant-a');
    await resolvers.Query.cadenceSteps(undefined, {}, ctx);
    expect(cadenceStep.findMany).toHaveBeenCalledWith({
      where: { cadence: { tenantId: 'tenant-a' } },
      take: 20,
      skip: 0,
    });
  });

  it('refuses the cadenceSteps list with no verified tenant instead of reading everything', async () => {
    const { ctx, cadenceStep } = ctxFor(null);
    await expect(resolvers.Query.cadenceSteps(undefined, {}, ctx)).rejects.toThrow(/no verified tenant/);
    expect(cadenceStep.findMany).not.toHaveBeenCalled();
  });

  it('filters stepExecutions through the enrollment tenant', async () => {
    const { ctx, stepExecution } = ctxFor('tenant-a');
    await resolvers.Query.stepExecutions(undefined, {}, ctx);
    expect(stepExecution.findMany).toHaveBeenCalledWith({
      where: { enrollment: { tenantId: 'tenant-a' } },
      take: 20,
      skip: 0,
    });
  });

  it('reads a single step by id through the parent filter, not findUnique', async () => {
    const { ctx, cadenceStep } = ctxFor('tenant-a');
    await resolvers.Query.cadenceStep(undefined, { id: 'step-1' }, ctx);
    expect(cadenceStep.findFirst).toHaveBeenCalledWith({
      where: { id: 'step-1', cadence: { tenantId: 'tenant-a' } },
    });
  });

  it('refuses to update a step the verified tenant cannot see', async () => {
    const { ctx, cadenceStep } = ctxFor('tenant-a');
    cadenceStep.findFirst.mockResolvedValueOnce(null as any);
    await expect(
      resolvers.Mutation.updateCadenceStep(undefined, { id: 'step-x', input: { subject: 'x' } }, ctx)
    ).rejects.toThrow(/no cadence step with that id/);
    expect(cadenceStep.update).not.toHaveBeenCalled();
  });

  it('refuses to create a step under a template the verified tenant cannot see', async () => {
    const { ctx, cadenceStep, cadenceTemplate } = ctxFor('tenant-a');
    cadenceTemplate.findFirst.mockResolvedValueOnce(null as any);
    await expect(
      resolvers.Mutation.createCadenceStep(undefined, { input: { cadenceId: 'cad-x' } }, ctx)
    ).rejects.toThrow(/no cadence template with that id/);
    expect(cadenceStep.create).not.toHaveBeenCalled();
  });

  it('context refuses a request whose tenant the server did not verify', async () => {
    const create = buildContext({} as any);
    await expect(
      create({ request: new Request('http://cadence/graphql', { headers: { 'x-tenant-id': 'tenant-b' } }) })
    ).rejects.toThrow(/no verified tenant/);
  });

  it('context uses the server-verified tenant and ignores the caller header', async () => {
    const create = buildContext({} as any);
    const ctx = await create({
      request: new Request('http://cadence/graphql', {
        headers: { 'x-tenant-id': 'tenant-b', [VERIFIED_TENANT_HEADER]: 'tenant-a' },
      }),
    });
    expect(ctx.tenantId).toBe('tenant-a');
  });
});
