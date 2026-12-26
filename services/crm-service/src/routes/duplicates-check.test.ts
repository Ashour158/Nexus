import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerDuplicateRulesRoutes } from './duplicate-rules.routes.js';
import { createDedupService } from '../services/dedup.service.js';

vi.mock('../lib/team-resolver.js', () => ({ resolveTeamMemberIds: async () => ['u'] }));
vi.mock('../lib/sharing.js', () => ({
  filterReadableRecords: async (_db: unknown, _tenant: string, _actor: unknown, _module: string, rows: {id:string}[]) =>
    rows.filter(row => row.id !== 'private'),
}));

it('scopes both record checks and clusters before matching and masks forbidden deal fields',async()=>{
  const app=Fastify();
  let permissions=['settings:read'];
  const blocked:string[]=[];
  const actor={tenantId:'tenant',sub:'u',roles:['REP']};
  app.addHook('preHandler', async req=>{req.user={...actor,permissions} as never;});
  const findMany=vi.fn(async()=>['a','b','private'].map(id=>({
    id,name:'Renewal',currency:'KWD',amount:'12000.125',stageId:'s',ownerId:'u',description:'SECRET',
  })));
  const db={
    deal:{findMany},
    stage:{findMany:vi.fn(async()=>[{id:'s',name:'Negotiation'}])},
    manualShare:{findMany:async()=>[]},
    duplicateRule:{findMany:async()=>[{id:'rule',name:'By name',matchFields:['name'],matchType:'EXACT'}]},
    fieldPermission:{findMany:async()=>blocked.map(field=>({field,canRead:false}))},
  };
  try {
    await registerDuplicateRulesRoutes(app,db as never,createDedupService(db as never));
    const check=()=>app.inject({method:'POST',url:'/api/v1/duplicates/check',payload:{module:'deal',recordData:{name:'Renewal'}}});
    expect((await check()).statusCode).toBe(403);
    expect(findMany).not.toHaveBeenCalled();
    permissions=['deals:read:own'];
    const result=await check();
    expect(result.statusCode,result.payload).toBe(200);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'tenant',deletedAt:null,AND:[{ownerId:'u'}]}}));
    expect(result.payload).not.toMatch(/SECRET|private|ownerId/);
    expect(result.json().data.matches[0].display).toEqual({name:'Renewal',amount:'12000.125',currency:'KWD',stage:'Negotiation'});
    blocked.push('amount','stageId');
    expect((await check()).json().data.matches[0].display).toEqual({name:'Renewal'});
    const list=await app.inject('/api/v1/duplicates?module=deal');
    expect(list.statusCode,list.payload).toBe(200);
    expect(list.payload).not.toMatch(/private|amount|SECRET|stageId/);
    expect(list.json().data.clusters[0].recordIds).toEqual(['a','b']);
    const many = Array.from({length:2000}, (_,i) => ({id:'d'+i, name:'Different',ownerId:'u'}));
    for (let i=0;i<2000;i+=500) findMany.mockResolvedValueOnce(many.slice(i,i+500) as never);
    findMany.mockResolvedValueOnce([{id:'private',name:'Renewal',ownerId:'other'}] as never);
    const editing=await app.inject({method:'POST',url:'/api/v1/duplicates/check',payload:{
      module:'deal',recordData:{id:'editing',name:'Renewal'},
    }});
    expect(editing.json().data).toMatchObject({truncated:false,matches:[]});
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where:expect.objectContaining({id:{not:'editing'}}),cursor:{id:'d1999'},skip:1,
    }));
    blocked.push('name');
    expect((await check()).json().data.matches).toEqual([]);
  } finally {await app.close();}
});
