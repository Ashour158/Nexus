import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { PrismaClient } from '../../../node_modules/.prisma/auth-client/index.js';
import { registerDeskAgentRoutes } from '../src/routes/desk-agents.routes.js';

const url = new URL(process.env.AUTH_DATABASE_URL!);
assert.equal(url.hostname,'127.0.0.1');
assert.equal(url.pathname,'/qa_nx37');
const db=new PrismaClient();
const app=Fastify();
const tenantId=randomUUID(), departmentId=randomUUID(), deskTenantId=randomUUID();
const roles=['SUPER_ADMIN','ADMIN','SALES_MANAGER','SALES_REP','FINANCE','CUSTOMER_SUCCESS','MARKETING','READ_ONLY'];
const ids=roles.map(()=>randomUUID());
const agents=ids.map(userId=>({userId,deskUserId:randomUUID()}));
process.env.DESK_AGENT_ACCESS_TOKEN=randomUUID();
process.env.NEXUS_DESK_WORKSPACES=JSON.stringify([{tenantId,departmentId,deskTenantId,url:'https://desk.example.test',seats:1,agents}]);
app.addHook('preHandler',async req=>{
  const i=Number(req.headers.actor);
  if(Number.isInteger(i))Object.assign(req,{user:{tenantId,sub:ids[i],roles:[roles[i]]}});
});
await registerDeskAgentRoutes(app,db as never);
const act=async(i:number,action:string,userId?:string)=>(await app.inject({method:'POST',url:'/api/v1/service-workspace',headers:{actor:String(i)},payload:{action,userId}})).statusCode;
const decision=async(i:number,email=ids[i]+'@example.test',desk=deskTenantId)=>(await app.inject({
  method:'POST',url:'/api/v1/internal/desk/agent-access',headers:{'x-service-token':process.env.DESK_AGENT_ACCESS_TOKEN!},
  payload:{deskTenantId:desk,deskUserId:agents[i]!.deskUserId,deskEmail:email},
})).json().data;
const check=async(...args:Parameters<typeof decision>)=>(await decision(...args)).allowed;
try{
  await db.tenant.create({data:{id:tenantId,slug:tenantId,name:'Synthetic'}});
  await db.department.create({data:{tenantId,id:departmentId,name:'Service'}});
  for(const [i,id] of ids.entries()) {
    await db.user.create({data:{tenantId,id,email:id+'@example.test',emailVerified:true,keycloakId:id,firstName:'Test',lastName:String(i),
      profile:{create:{tenantId,departmentId:i===2||i===3?departmentId:null}}}});
  }
  for(const [i,id] of ids.entries()){
    assert.equal(await check(i),false);
    if(i!==0)assert.equal(await act(i,'invite',ids[2]),403);
    assert.equal(await act(i,'accept'),409);
    if(i!==2&&i!==3)assert.equal(await act(0,'invite',id),i===0?403:409);
  }
  const outcomes=await Promise.all([act(0,'invite',ids[2]),act(0,'invite',ids[3])]);
  assert.deepEqual([...outcomes].sort(),[200,409]);
  const i=2+outcomes.indexOf(200);
  assert.equal(await check(i),false);
  assert.equal(await act(i,'accept'),200);
  assert.equal(await check(i),true);
  const original=(await decision(i)).grantId;
  assert.match(original,/^[a-f0-9-]{36}$/);
  for(const token of ['','invalid'])assert.equal((await app.inject({method:'POST',url:'/api/v1/internal/desk/agent-access',headers:{'x-service-token':token},payload:{}})).statusCode,401);
  assert.equal(await check(i,'wrong@example.test'),false);
  assert.equal(await check(i,undefined,randomUUID()),false);
  assert.equal(await act(0,'revoke',ids[i]),200);
  assert.equal(await check(i),false);
  assert.equal(await act(0,'invite',ids[i]),200);
  assert.equal(await act(i,'accept'),200);
  assert.notEqual((await decision(i)).grantId,original);
  const where={userId:ids[i]!};
  await db.userProfile.update({where,data:{departmentId:null}});
  await db.userProfile.update({where,data:{departmentId}});
  assert.equal(await check(i),false);
  assert.equal(await db.auditLog.count({where:{tenantId,resource:'ServiceAgentGrant'}}),5);
  console.log('PASS 8 CRM roles, self-invite, department isolation, last seat, acceptance, wrong email, wrong tenant, revoke, transfer and return');
}finally{
  await app.close();
  await db.serviceAgentGrant.deleteMany({where:{tenantId}});
  await db.auditLog.deleteMany({where:{tenantId}});
  await db.department.deleteMany({where:{tenantId}});
  await db.tenant.deleteMany({where:{id:tenantId}});
  await db.$disconnect();
}
