import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerHealthRoutes } from './health.js';
import { currentTenantScope } from './tenant-scope.js';
import { callInternalService } from './internal-client.js';
import { registerSetupAudit } from './setup-audit.js';

vi.mock('./internal-client.js', () => ({callInternalService: vi.fn()}));

it('captures a tenant-bound before and after for a successful setting change without copying secrets', async () => {
  const app = Fastify();
  app.addHook('onRequest', async req => {
    Object.assign(req, {user:{sub:'admin',tenantId:'alpha'}});
  });
  const findFirst = vi.fn(async () => {
    await Promise.resolve();
    expect(currentTenantScope()).toMatchObject({tenantId:'alpha',userId:'admin'});
    return {name:'VAT',rate:0.1,secret:'hidden'};
  });
  registerSetupAudit(app, {taxRate:{findFirst}});
  app.patch('/api/v1/tax-rates/:id', async () => ({success:true,data:{id:'tax',name:'VAT',rate:0.2,secret:'hidden'}}));
  try {
    await app.inject({method:'PATCH',url:'/api/v1/tax-rates/tax'});
    expect(findFirst).toHaveBeenCalledWith({where:{tenantId:'alpha',id:'tax'}});
    expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({
      tenantId:'alpha', body:expect.objectContaining({action:'UPDATE',userId:'admin',resource:'TaxRate',
        oldValue:{name:'VAT',rate:0.1},newValue:{name:'VAT',rate:0.2}}),
    }));
  } finally { await app.close(); }
});

it('does not submit audits or send any duplicate payload when serving health probes', async () => {
  vi.clearAllMocks();
  const app = Fastify();
  const errors: unknown[] = [];
  app.addHook('onError', async (_request,_reply,error) => { errors.push(error); });
  registerSetupAudit(app, {});
  registerHealthRoutes(app, 'finance-service', []);
  try {
    for (const url of ['/health','/ready']) {
      const response = await app.inject({method:'GET',url});
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({service:'finance-service',status:'healthy'});
    }
    expect(callInternalService).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});

it('audits API token rotation and feature flag changes without token material', async () => {
  vi.clearAllMocks();
  const app = Fastify();
  app.addHook('onRequest', async req => { Object.assign(req,{user:{sub:'admin',tenantId:'alpha'}}); });
  registerSetupAudit(app, {
    apiToken:{findFirst: async () => ({id:'old',name:'ERP',tokenHash:'redacted'})},
    featureFlag:{findFirst: async () => ({key:'search',enabled:false})},
  });
  app.post('/api/v1/integrations/api-tokens/:id/rotate', async () => ({
    success:true,data:{token:'redacted',record:{id:'new',name:'ERP',rotatedFrom:'old',tokenPrefix:'redacted'}},
  }));
  app.put('/api/v1/feature-flags/:key', async () => ({success:true,data:{key:'search',enabled:true}}));
  try {
    await app.inject({method:'POST',url:'/api/v1/integrations/api-tokens/old/rotate'});
    await app.inject({method:'PUT',url:'/api/v1/feature-flags/search'});
    const calls = vi.mocked(callInternalService).mock.calls;
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls)).not.toContain('redacted');
    expect(calls[0]?.[0].body).toMatchObject({resource:'ApiToken',resourceId:'new',newValue:{rotatedFrom:'old'}});
    expect(calls[1]?.[0].body).toMatchObject({resource:'FeatureFlag',oldValue:{enabled:false},newValue:{enabled:true}});
  } finally { await app.close(); }
});

it('records exchange rate changes with pair, actor and original decimal', async () => {
  const app = Fastify();
  app.addHook('onRequest', async req => { Object.assign(req, { user: { sub: 'operator', tenantId: 'one' } }); });
  const rate = { id: 'fx', fromCurrency: 'SAR', toCurrency: 'USD' };
  registerSetupAudit(app, { exchangeRate: { findFirst: async () => ({ ...rate, rate: { toString: () => '0.25' } }) } });
  app.patch('/api/v1/exchange-rates/:id', async () => ({ success: true, data: { ...rate, rate: '0.26' } }));
  try {
    await app.inject({ method: 'PATCH', url: '/api/v1/exchange-rates/fx' });
    expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'one', body: expect.objectContaining({
        action: 'UPDATE', resource: 'ExchangeRate', userId: 'operator',
        oldValue: { fromCurrency: 'SAR', toCurrency: 'USD', rate: '0.25' },
        newValue: { fromCurrency: 'SAR', toCurrency: 'USD', rate: '0.26' },
      }),
    }));
  } finally { await app.close(); }
});
