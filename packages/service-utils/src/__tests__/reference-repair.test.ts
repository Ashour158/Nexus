import Fastify from 'fastify';
import {it,expect,vi,afterEach} from 'vitest';
import {registerReferenceRepair} from '../reference-repair.js';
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
  registerReferenceRepair(app,service,{activity:{findMany},rFQ:{findMany}});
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
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'t',id:{gt:'abc'},type:'TASK'}}));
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
    where:{tenantId:'t'},select:{id:true,rfqNumber:true},
  }));
  expect(callInternalService).toHaveBeenCalledWith(expect.objectContaining({
    path:'/api/v1/internal/codes/RFQ/register',
    body:expect.objectContaining({entityId:'q1',sourceCode:'REQ-1'}),
  }));
  await app.close();
});
