import { it,expect,vi } from 'vitest';
import Fastify from 'fastify';
import { registerJourneysRoutes } from './journeys.routes.js';

it('exposes only active journey names to campaign readers without granting workflow access', async()=>{
  const app = Fastify();
  const findMany = vi.fn(async()=>[{id:'published',name:'Nurture'}]);
  app.addHook('onRequest',async request=>{
    Object.assign(request,{user:{tenantId:'demo',permissions:['campaigns:read']}});
  });
  await registerJourneysRoutes(app,{journey:{findMany},commandJourney:{findMany:async()=>[{id:'one',name:'Campaign'}]}} as never);
  try {
    const picker = await app.inject({url:'/api/v1/journeys?picker=campaign'});
    expect(picker.statusCode).toBe(200);
    expect(picker.json().data).toEqual([{id:'cmd:one',name:'Campaign'},{id:'published',name:'Nurture'}]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where:{tenantId:'demo',status:'ACTIVE'},select:{id:true,name:true},
    }));
    expect((await app.inject({url:'/api/v1/journeys'})).statusCode).toBe(403);
    expect(findMany).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
