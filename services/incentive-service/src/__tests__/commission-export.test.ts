import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@nexus/service-utils';
import { registerCommissionRoutes } from '../routes/commission.routes.js';
import { createCommissionService } from '../services/commission.service.js';

it('returns a complete statement list above 500 and fails visibly above 5000', async () => {
  const app = Fastify();
  const findMany = vi.fn(async ({ take }: { take: number }) =>
    Array.from({ length: take }, (_, id) => ({ id })));
  const service = createCommissionService({ commissionStatement: { findMany } } as never);
  app.addHook('preHandler', async request => {
    Object.assign(request, { user: { tenantId: 't', sub: 'rep', permissions: [PERMISSIONS.COMMISSION.READ] } });
  });
  await registerCommissionRoutes(app, service);
  const read = () => app.inject({ method: 'GET', url: '/api/v1/commission/statements?ownerId=other&periodMonth=2026-12' });
  try {
    const overflow = await read();
    expect(overflow.statusCode).toBe(422);
    expect(overflow.json()).toEqual({ success: false, error: expect.stringMatching(/5000/) });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 5001, where: expect.objectContaining({ tenantId: 't', ownerId: 'rep', periodMonth: '2026-12' }),
    }));
    findMany.mockResolvedValueOnce(Array.from({ length: 5000 }, (_, id) => ({ id })));
    expect((await read()).json().data).toHaveLength(5000);
  } finally {
    await app.close();
  }
});
