import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerTerritoryInternalRoutes } from './internal.routes.js';

afterEach(() => { vi.unstubAllEnvs(); });

it('returns the same-tenant active territory name for the CRM projection and refuses mismatched tenants', async () => {
  const token = 'territory-route-unit-test-00000000000000000000000';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN',token);
  const app = Fastify();
  const assign = vi.fn(async()=>({territoryId:'region1',ownerId:'rep1'}));
  const getTerritory = vi.fn(async()=>({name:'Cairo East',isActive:true}));
  await registerTerritoryInternalRoutes(app,{assign,getTerritory} as never);
  const fields = {country:'EG',city:'Cairo',region:'Cairo Governorate',postalCode:'12345'};
  const call = (tenantId:string) => app.inject({
    method:'POST',url:'/api/v1/internal/territories/assign',
    headers:{'x-tenant-id':'tenant1','x-service-token':token},
    payload:{tenantId,entityType:'lead',fields},
  });
  try {
    expect((await call('tenant2')).statusCode).toBe(400);
    expect(assign).not.toHaveBeenCalled();
    const response = await call('tenant1');
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({territoryId:'region1',ownerId:'rep1',territoryName:'Cairo East'});
    expect(assign).toHaveBeenCalledWith('tenant1','lead',fields);
    expect(getTerritory).toHaveBeenCalledWith('tenant1','region1');
    getTerritory.mockResolvedValueOnce({name:'Retired',isActive:false});
    expect((await call('tenant1')).json().data).toEqual({territoryId:null,ownerId:null});
  } finally {
    await app.close();
  }
});
