import Fastify from 'fastify';
import {it,expect,vi,afterEach} from 'vitest';
import {reviewedEdit} from '../lib/review-events.js';
import {registerAccountCodeRecovery} from './account-code-recovery.js';

const at = new Date('2026-12-01T00:00:00Z');
const reviewed = {id:'account',code:'ACC-17',updatedAt:at.toISOString()};
const row = {id:'account',name:'Synthetic buyer',code:null,updatedAt:at};
const request = vi.fn();
function register(...entries: {entityId:string;code:string}[]) {
  request.mockResolvedValueOnce(Response.json({success:true,data:{entries}}));
}
function setup() {
  vi.stubEnv('METADATA_SERVICE_URL','https://metadata.test');
  vi.stubEnv('INTERNAL_SERVICE_TOKEN','test-register-token');
  vi.stubGlobal('fetch',request);
  const app = Fastify();
  const tx = {
    $executeRaw:vi.fn(),fieldChangeLog:{createMany:vi.fn()},outboxMessage:{create:vi.fn()},
    account:{findFirst:vi.fn().mockResolvedValue(null),update:vi.fn().mockResolvedValue({...row,ownerId:'owner'})},
  };
  const findMany=vi.fn();
  const $transaction=vi.fn(async handler=>handler(tx));
  app.addHook('preHandler',async req=>{
    Object.assign(req,{user:{tenantId:'workspace',sub:'admin',roles:[req.headers.role],permissions:['settings:update']}});
  });
  registerAccountCodeRecovery(app,{$transaction,account:{findMany}} as never);
  const post=(payload:object,role='SUPER_ADMIN')=>app.inject({method:'POST',url:'/accounts/code-recovery',headers:{role},payload});
  return {app,post,findMany,tx,$transaction};
}
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.resetAllMocks();});

it('rejects tenant overrides and entries from ordinary administrators',async()=>{
  const {app,findMany,post}=setup();
  expect((await post({action:'preview'},'ADMIN')).statusCode).toBe(403);
  expect((await post({action:'apply',entries:[reviewed]},'ADMIN')).statusCode).toBe(403);
  expect((await post({action:'preview',tenantId:'another'})).statusCode).toBe(400);
  expect((await post({action:'apply',entries:[]})).statusCode).toBe(400);
  expect(findMany).not.toHaveBeenCalled();
  await app.close();
});

it('previews without allocating and separates collisions and unregistered accounts',async()=>{
  const {app,findMany,post,$transaction}=setup();
  findMany.mockResolvedValueOnce([row,{...row,id:'b'},{...row,id:'c'}]).mockResolvedValueOnce([{code:'acc-18'}]);
  register({entityId:'account',code:'ACC-17'},{entityId:'b',code:'ACC-18'});
  const preview=await post({action:'preview'});
  expect(preview.json().data.entries).toEqual([
    expect.objectContaining({...reviewed,reason:null}),
    expect.objectContaining({id:'b',code:null,reason:'conflict'}),
    expect.objectContaining({id:'c',code:null,reason:'unavailable'}),
  ]);
  expect(findMany.mock.calls[0]![0].where).toEqual({
    tenantId:'workspace',deletedAt:null,archiveHeldAt:null,OR:[{code:null},{code:''}],
  });
  expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({tenantId:'workspace',inspectAccountCodes:true});
  expect($transaction).not.toHaveBeenCalled();
  await app.close();
});

it('revalidates the approved code and writes history with a single account event',async()=>{
  const {app,findMany,post,tx,$transaction}=setup();
  findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
  register({entityId:'account',code:'ACC-17'});
  // Prisma operations are thenables. Suppression must still be active during execution.
  tx.account.update.mockImplementationOnce(()=>({
    then(finish:(result:object)=>void){
      expect(reviewedEdit.getStore()).toEqual({tenantId:'workspace',module:'account',recordId:'account'});
      finish({...row,ownerId:'owner'});
    },
  }));
  const applied=await post({action:'apply',entries:[reviewed]});
  expect(applied.json().data).toEqual({applied:1});
  expect(tx.$executeRaw).toHaveBeenCalledOnce();
  expect(tx.account.update).toHaveBeenCalledWith({
    where:{tenantId:'workspace',deletedAt:null,archiveHeldAt:null,code:null,id:'account',updatedAt:at},data:{code:'ACC-17'},
  });
  expect(tx.fieldChangeLog.createMany).toHaveBeenCalledWith({data:[expect.objectContaining({
    tenantId:'workspace',objectId:'account',fieldName:'code',changedBy:'admin',oldValue:null,newValue:'ACC-17',
  })]});
  expect(tx.outboxMessage.create).toHaveBeenCalledWith({data:expect.objectContaining({tenantId:'workspace',eventType:'account.updated'})});
  findMany.mockResolvedValueOnce([]);
  expect((await post({action:'apply',entries:[reviewed]})).statusCode).toBe(409);
  expect($transaction).toHaveBeenCalledOnce();
  await app.close();
});

it('refuses changed, conflicting or unverified assignments without a partial write',async()=>{
  const {app,findMany,post,$transaction}=setup();
  for (const entry of [{...reviewed,code:'OTHER'},{...reviewed,updatedAt:new Date(0).toISOString()},reviewed]) {
    findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce(entry===reviewed ? [{code:'ACC-17'}] : []);
    register({entityId:'account',code:'ACC-17'});
    expect((await post({action:'apply',entries:[entry]})).statusCode).toBe(409);
  }
  findMany.mockResolvedValueOnce([row]);
  request.mockResolvedValueOnce(Response.json({success:true,data:{checked:1}}));
  expect((await post({action:'apply',entries:[reviewed]})).statusCode).toBe(503);
  expect($transaction).not.toHaveBeenCalled();
  await app.close();
});
