import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerQueryAnalyticsRoutes } from './query.routes.js';

const internal = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async importOriginal => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(),
  callInternalService: internal,
}));

it('checks sharing before offering a whole-workspace summary and preserves direct query denials', async () => {
  const app = Fastify();
  let permissions = ['analytics:read', 'deals:read:own'];
  app.addHook('preHandler', async request => {
    Object.assign(request, { user: { sub:'rep', tenantId:'tenant', permissions, roles:['REP'] } });
  });
  const probe = () => app.inject({method:'GET',url:'/api/v1/analytics/datasets?check=deals'});
  try {
    await registerQueryAnalyticsRoutes(app, {} as never);
    expect((await probe()).json()).toEqual({success:true,data:{allowed:false}});
    expect(internal).not.toHaveBeenCalled();
    const denied = await app.inject({method:'GET',url:'/api/v1/analytics/query/fields?dataset=deals'});
    expect(denied.statusCode).toBe(403);
    permissions = ['analytics:read', 'deals:read'];
    internal.mockResolvedValueOnce({data:{allowed:false}}).mockResolvedValueOnce({data:{allowed:true}});
    expect((await probe()).json().data.allowed).toBe(false);
    expect(internal).toHaveBeenCalledWith(expect.objectContaining({
      tenantId:'tenant', body:{roles:['REP'],modules:['deal']},
    }));
    expect((await probe()).json().data.allowed).toBe(true);
    internal.mockRejectedValueOnce(new Error('CRM unavailable'));
    expect((await probe()).statusCode).toBe(500);
  } finally {
    await app.close();
  }
});
