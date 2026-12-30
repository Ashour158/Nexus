import Fastify from 'fastify';
import {it,expect,vi,afterEach} from 'vitest';
import { currentTenantScope } from '../tenant-scope.js';
import {registerReferenceRepair,referenceScanner} from '../reference-repair.js';
import {callInternalService} from '../internal-client.js';
import {PERMISSIONS} from '../rbac.js';
vi.mock('../internal-client.js',()=>({callInternalService:vi.fn()}));
afterEach(()=>{vi.unstubAllEnvs();vi.resetAllMocks();});
async function setup(service='crm-service'){
  vi.stubEnv('METADATA_SERVICE_URL','http://metadata');
  const app=Fastify();
  const findMany=vi.fn();
  app.addHook('onRequest',async req=>{
    Object.assign(req,{user:{tenantId:'t',sub:'u',roles:[req.headers.role],permissions:[PERMISSIONS.SETTINGS.UPDATE]}});
  });
  registerReferenceRepair(app,service,{activity:{findMany},rFQ:{findMany},account:{findMany},subscription:{findMany},productKit:{findMany}});
  const post=(body:Record<string,string>,role='SUPER_ADMIN')=>app.inject({method:'POST',url:'/api/v1/settings/reference-repair',headers:{role},payload:body});
  return {app,findMany,post};
}
it('restricts replay to the super admin and service models',async()=>{
  const {app,findMany,post}=await setup();
  expect((await post({entityType:'TASK'},'ADMIN')).statusCode).toBe(403);
  expect((await post({entityType:'INVOICE'})).statusCode).toBe(400);
  expect((await post({entityType:'TASK',after:'!'})).statusCode).toBe(400);
  expect(findMany).not.toHaveBeenCalled();
  await app.close();
});
it('pages tasks separately and derives tenant and actor only from the signed identity',async()=>{
  const {app,findMany,post}=await setup();
  findMany.mockResolvedValue(Array.from({length:11},(_,i)=>({id:'r'+i})));
  vi.mocked(callInternalService).mockResolvedValue({success:true,data:{code:'C'}});
  expect((await post({entityType:'TASK',tenantId:'other',after:'abc'})).json().data).toEqual({checked:10,after:'r9'});
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'t',id:{gt:'abc'},type:'TASK',deletedAt:null}}));
  expect(callInternalService).toHaveBeenCalledTimes(10);
  expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({tenantId:'t',body:expect.objectContaining({actorId:'u',tenantId:'t'})}));
  await app.close();
});
it('does not acknowledge incomplete metadata replies',async()=>{
  const {app,findMany,post}=await setup();
  findMany.mockResolvedValue([{id:'r1'}]);
  vi.mocked(callInternalService).mockResolvedValue({success:false});
  expect((await post({entityType:'ACTIVITY'})).statusCode).toBe(503);
  await app.close();
});

it('reads RFQ numbers from the generated Finance delegate within the signed tenant',async()=>{
  const {app,findMany,post}=await setup('finance-service');
  findMany.mockResolvedValue([{id:'q1',rfqNumber:'REQ-1'}]);
  vi.mocked(callInternalService).mockResolvedValue({success:true,data:{code:'C'}});
  expect((await post({entityType:'RFQ'})).json().data).toEqual({checked:1,after:null});
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    where:{tenantId:'t',deletedAt:null},select:{id:true,rfqNumber:true},
  }));
  expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({
    path:'/api/v1/internal/codes/RFQ/register',
    body:expect.objectContaining({entityId:'q1',sourceCode:'REQ-1'}),
  }));
  await app.close();
});

it('resumes the same page after lost acknowledgements and rotates workspaces under tenant scope', async () => {
  const findMany=vi.fn(async ({where})=>{
    expect(currentTenantScope()?.tenantId).toBe(where.tenantId);
    return where.id?[{id:'end'}]:Array.from({length:51},(_,i)=>({id:'id-'+i}));
  });
  const empty={findMany:vi.fn().mockResolvedValue([])};
  const scanner=referenceScanner('workflow-service',{
    workflowTemplate:{findMany},journey:empty,commandJourney:empty,automationRule:empty,
  },'http://metadata');
  scanner.observe('a',100);
  scanner.observe('b',100);
  const send=vi.mocked(callInternalService);
  send.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({success:true,data:{checked:50}})
    .mockResolvedValueOnce({success:true,data:{checked:49}}).mockResolvedValueOnce({success:true,data:{checked:50}})
    .mockResolvedValueOnce({success:true,data:{checked:1}});
  await Promise.all([scanner.tick(100),scanner.tick(100)]);
  expect(findMany).toHaveBeenCalledTimes(1);
  await scanner.tick(101);
  expect(scanner.status('a','WORKFLOW').retrying).toBe(true);
  expect(scanner.status('b','WORKFLOW').scanning).toBe(true);
  // Fairly visit the other three due sources in both tenants before the next page.
  for(let i=0;i<6;i++) await scanner.tick(102);
  expect(empty.findMany).toHaveBeenCalledTimes(6);
  expect(empty.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where:{tenantId:'a',status:{not:'ARCHIVED'}},
  }));
  await scanner.tick(102);
  expect(scanner.status('b','WORKFLOW').retrying).toBe(true);
  await scanner.tick(5100);
  expect(findMany.mock.calls[3]?.[0].where).toEqual({tenantId:'a'});
  await scanner.tick(5102);
  expect(findMany.mock.calls[4]?.[0].where).toEqual({tenantId:'b',id:{gt:'id-49'}});
  expect(scanner.status('b','WORKFLOW').completed).toBe(5102);
  expect(send.mock.calls[0]?.[0]).toMatchObject({tenantId:'a',path:'/api/v1/internal/codes/WORKFLOW/reconcile'});
});

it('discovers inactive workspaces using only database tenant IDs and reports unavailable discovery',async()=>{
  const query=vi.fn().mockRejectedValueOnce(new Error('missing function')).mockResolvedValue([{tenant_id:'quiet'}]);
  const findMany=vi.fn().mockResolvedValue([]);
  const scanner=referenceScanner('finance-service',{$queryRaw:query,product:{findMany}},'http://metadata');
  expect(await scanner.discover()).toBe(false);
  expect(scanner.status('quiet','RFQ').discoveryAvailable).toBe(false);
  expect(await scanner.discover()).toBe(true);
  expect(query.mock.calls.slice(1).map(args=>args[1])).toEqual([
    'Product','RFQ','Quote','SalesOrder','Invoice','Contract','Subscription','ProductKit',
    'DiscountRequest','Vendor','Payment','InvoiceCredit','CommissionRecord',
  ]);
  await scanner.tick();
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'quiet'}}));
});

it('reviews held and archived sources without sending private fields or allocating codes',async()=>{
  const {app,findMany,post}=await setup();
  const inspect=(role='SUPER_ADMIN',after='start')=>app.inject({method:'GET',headers:{role},
    url:'/api/v1/settings/reference-repair?entityType=ACCOUNT&inspect=filings&after='+after});
  try {
    expect((await inspect('ADMIN')).statusCode).toBe(403);
    expect((await inspect('SUPER_ADMIN','!')).statusCode).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
    const entries=Array.from({length:51},(_,i)=>({id:'a'+i,code:'A'+i,
      name:'secret',archiveHeldAt:i===0?new Date():null,deletedAt:i===1?new Date():null}));
    findMany.mockResolvedValue(entries);
    vi.mocked(callInternalService).mockResolvedValueOnce({success:true,data:{
      entries:entries.slice(0,50).map(row=>({entityId:row.id,code:null,status:'missing'})),
    }});
    const result=await inspect();
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'t',id:{gt:'start'},deletedAt:{}},take:51}));
    const page=result.json().data;
    expect(page.entries).toHaveLength(50);
    expect(page.after).toBe('a49');
    expect(page.entries.slice(0,3).map((r:{source:string})=>r.source)).toEqual(['held','archived','active']);
    expect(page.entries[0]).toMatchObject({sourceCode:'A0',status:'missing',code:null});
    expect(callInternalService).toHaveBeenCalledTimes(1);
    expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({
      path:'/api/v1/internal/codes/ACCOUNT/reconcile',
      body:{tenantId:'t',inspectFilings:true,records:entries.slice(0,50).map(e=>({entityId:e.id,sourceCode:e.code}))},
    }));
    findMany.mockResolvedValue([]);
    expect((await post({entityType:'ACCOUNT'})).statusCode).toBe(200);
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where:{tenantId:'t',archiveHeldAt:null,deletedAt:null},
    }));
  } finally {await app.close();}
});

it('rejects incomplete, reordered or unsupported filing comparisons',async()=>{
  const {app,findMany}=await setup('finance-service');
  findMany.mockResolvedValue([{id:'p',sku:'PART'}]);
  try {
    for(const data of [{checked:1},{entries:[]},{entries:[{entityId:'other',status:'missing',code:null}]},
        {entries:[{entityId:'p',status:'invalid',code:'PART'}]}]) {
      vi.mocked(callInternalService).mockResolvedValueOnce({success:true,data});
      const result=await app.inject({method:'GET',headers:{role:'SUPER_ADMIN'},
        url:'/api/v1/settings/reference-repair?entityType=PRODUCT_KIT&inspect=filings'});
      expect(result.statusCode).toBe(503);
    }
  } finally {await app.close();}
});

it('keeps customer subscriptions separate from SaaS plans during replay',async()=>{
  for(const [service,entityType] of [['billing-service','SUBSCRIPTION'],['finance-service','FINANCE_SUBSCRIPTION']] as const) {
    const {app,findMany,post}=await setup(service);
    try {
      findMany.mockResolvedValue([{id:'same'}]);
      vi.mocked(callInternalService).mockResolvedValue({success:true,data:{code:'S1'}});
      expect((await post({entityType})).statusCode).toBe(200);
      expect(callInternalService).toHaveBeenLastCalledWith(expect.objectContaining({
        path:'/api/v1/internal/codes/'+entityType+'/register',
      }));
      expect((await post({entityType:entityType==='SUBSCRIPTION'?'FINANCE_SUBSCRIPTION':'SUBSCRIPTION'})).statusCode).toBe(400);
    } finally {await app.close();}
  }
});
