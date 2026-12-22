import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('enforces the signed workspace plan before handlers even with a wildcard user and an unrelated tenant header', async () => {
  vi.stubEnv('NEXUS_COMMERCIAL_POLICY_JSON', JSON.stringify({
    tenants: ['target'], plans: { basics: ['crm-service'], full: ['finance-service'] },
  }));
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture-commercial-scope');
  vi.stubEnv('AUTH_SERVICE_URL', 'http://auth.internal');
  vi.stubEnv('AUDIT_TRAIL', 'off');
  const plan = vi.fn(async () => Response.json({success:true,data:{plan:{enabled:true,plan:'basics'}}}));
  vi.stubGlobal('fetch', plan);
  const { createService } = await import('../server.js');
  const app = await createService({ name:'finance-service', port:0,
    jwtSecret:'test-only-platform-commercial-feature-secret', corsOrigins:[] });
  const handler = vi.fn(async () => ({success:true}));
  app.post('/api/v1/quotes', handler);
  try {
    const call = (tenantId: string) => app.inject({ method:'POST', url:'/api/v1/quotes?tenantId=legacy',
      payload: {tenantId:'legacy',plan:'full'}, headers: {
        authorization: 'Bearer ' + app.jwt.sign({tenantId,sub:'super',permissions:['*']}),
        'x-tenant-id':'legacy',
      },
    });
    expect((await call('target')).statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(plan).toHaveBeenCalledWith('http://auth.internal/api/v1/internal/usage', expect.objectContaining({
      headers: expect.objectContaining({'x-tenant-id':'target'}),
    }));
    expect((await call('legacy')).statusCode).toBe(200);
    plan.mockResolvedValueOnce(Response.json({success:true,data:{plan:{enabled:true,plan:'full'}}}));
    expect((await call('target')).statusCode).toBe(200);
    plan.mockRejectedValueOnce(new Error('unavailable'));
    expect((await call('target')).statusCode).toBe(503);
    expect(handler).toHaveBeenCalledTimes(2);
  } finally { await app.close(); }
}, 30000);
