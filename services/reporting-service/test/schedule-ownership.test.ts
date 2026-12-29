import Fastify from 'fastify';
import {afterEach,expect,it,vi} from 'vitest';
import {registerSavedReportsRoutes} from '../src/routes/saved-reports.routes.js';
import {computeNextRun,isValidCron} from '../src/lib/schedule-runner.js';
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

it('rejects invalid calendar inputs and schedules in UTC without immediate delivery',()=>{
  expect(isValidCron('invalid')).toBe(false);
  expect(isValidCron('0 0 8 * * *')).toBe(false);
  expect(computeNextRun('0 8 * * 1',new Date('2027-01-04T08:00:01Z')).toISOString()).toBe('2027-01-11T08:00:00.000Z');
});

it('separates scheduler authorization, report ownership and verified recipients',async()=>{
  const api=Fastify();
  const actor={tenantId:'org',sub:'owner',roles:['MANAGER'],email:'owner@example.test',permissions:['settings:update','settings:read','analytics:read']};
  const report={id:'r',tenantId:actor.tenantId,ownerId:'owner',objectType:'deals',isShared:false};
  const db={savedReport:{findFirst:async({where}:{where:{ownerId:string}})=>where.ownerId===report.ownerId?report:null},
    reportSchedule:{create:vi.fn(async({data})=>data)},reportAuditLog:{create:vi.fn()}};
  api.addHook('onRequest',async req=>{Object.assign(req,{user:actor});});
  await registerSavedReportsRoutes(api,db as never);
  vi.stubEnv('INTERNAL_SERVICE_TOKEN','synthetic');
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({success:true,data:[actor]})));
  const post=(recipients:string[],cronExpr='0 8 * * 1')=>api.inject({method:'POST',url:'/api/v1/saved-reports/r/schedules',payload:{cronExpr,recipients}});
  try{
    expect((await post([actor.email])).statusCode).toBe(403);
    actor.permissions.push('analytics:export');
    actor.sub='other';
    expect((await post([actor.email])).statusCode).toBe(404);
    actor.sub='owner';
    expect((await post([actor.email],'bad')).statusCode).toBe(422);
    expect((await post(['unknown@example.test'])).statusCode).toBe(422);
    expect(db.reportSchedule.create).not.toHaveBeenCalled();
    const response=await post([actor.email,actor.email.toUpperCase()]);
    expect(response.statusCode,response.body).toBe(201);
    const data=response.json().data;
    expect(data.recipients).toEqual([actor.email]);
    expect(new Date(data.nextRunAt).getUTCHours()).toBe(8);
    expect(new Date(data.nextRunAt).getUTCDay()).toBe(1);
  }finally{await api.close();}
});
