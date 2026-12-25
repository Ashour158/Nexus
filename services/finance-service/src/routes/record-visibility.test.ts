import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerRecordVisibility } from './record-visibility.routes.js';

it('limits commercial links to the current owner scope and gives the same answer for an absent quote', async () => {
  const app = Fastify();
  const findFirst = vi.fn().mockResolvedValueOnce({ id: 'mine' }).mockResolvedValue(null);
  app.addHook('preHandler', async request => {
    Object.assign(request,{ user:{sub:'seller',tenantId:'workspace',roles:['SALES_REP'],
      permissions:['quotes:read','deals:read:own']} });
  });
  registerRecordVisibility(app, { quote:{findFirst}, salesOrder:{findFirst} } as never);
  try {
    for (const [path, readable] of [['orders/mine',true],['orders/other',false],['quotes/missing',false]] as const) {
      const result = await app.inject({method:'GET',url:'/api/v1/'+path+'/visibility'});
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({success:true,data:{readable}});
      expect(result.headers['cache-control']).toContain('no-store');
      expect(findFirst).toHaveBeenLastCalledWith({
        where:{tenantId:'workspace',id:path.split('/')[1],ownerId:{in:['seller']}},select:{id:true},
      });
    }
  } finally {
    await app.close();
  }
});
