import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { callInternalService } from './internal-client.js';
import { registerSetupAudit } from './setup-audit.js';

vi.mock('./internal-client.js', () => ({callInternalService: vi.fn()}));

it('captures a tenant-bound before and after for a successful setting change without copying secrets', async () => {
  const app = Fastify();
  app.addHook('onRequest', async req => {
    Object.assign(req, {user:{sub:'admin',tenantId:'alpha'}});
  });
  const findFirst = vi.fn().mockResolvedValue({name:'VAT',rate:0.1,secret:'hidden'});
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
