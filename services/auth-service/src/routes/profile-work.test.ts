import Fastify from 'fastify';
import {expect, it, vi} from 'vitest';
import { registerProfileRoutes } from './profile.routes.js';

async function profile() {
  const app=Fastify();
  app.addHook('onRequest',async req=>{Object.assign(req,{user:{sub:'employee',tenantId:'company'}});});
  const db={
    user:{
      update:vi.fn(async ({data})=>({profile:data.profile.upsert.update})),
      findFirst:vi.fn(async ({where})=>where.id==='boss'?{firstName:'Jo',lastName:'Jones'}:{
        passwordHash:'blocked',bookingToken:'blocked',profile:{managerId:'boss',departmentId:'dept',levelId:'level'}
      }),
      findMany:vi.fn(async()=>[]),count:vi.fn(async()=>0),
    },
    department:{findFirst:vi.fn(async()=>({name:'Service'}))},
    level:{findFirst:vi.fn(async()=>({name:'Specialist'}))},
  };
  await registerProfileRoutes(app,db as never);
  return {app,db};
}
it('saves personal and skills fields without permitting self promotion',async()=>{
  const {app,db}=await profile();
  try{
    const save=(payload:object)=>app.inject({method:'PUT',url:'/api/v1/profile/me',payload});
    expect((await save({firstName:'Nour',dateOfBirth:'',personalEmail:'',bio:'Field service',linkedInUrl:'',city:'Cairo'})).json().data.profile).toEqual(
      {dateOfBirth:null,personalEmail:'',bio:'Field service',linkedInUrl:'',city:'Cairo'});
    expect((await save({skills:['Sales'],certifications:[{name:'CRM',issuer:'Academy',year:'2025'}]})).statusCode).toBe(200);
    for(const key of ['departmentId','managerId','employeeId','levelId','jobTitle','hrData'])expect((await save({[key]:'fake'})).statusCode).toBeGreaterThanOrEqual(400);
    expect(db.user.update).toHaveBeenCalledTimes(2);
  } finally{await app.close();}
});
it('resolves the current reporting line and limits directory fields',async()=>{
  const {app,db}=await profile();
  try{
    const {data}=(await app.inject('/api/v1/profile/me')).json();
    expect(data.profile).toMatchObject({managerName:'Jo Jones',departmentName:'Service',levelName:'Specialist'});
    expect(data).not.toHaveProperty('passwordHash');
    expect(data).not.toHaveProperty('bookingToken');
    expect(db.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'company',id:'boss',isActive:true}}));
    await app.inject('/api/v1/profile/team');
    expect(db.user.findMany).toHaveBeenCalledWith(expect.objectContaining({select:expect.objectContaining({
      profile:{select:{jobTitle:true,department:true,departmentId:true,managerId:true}},
    })}));
  }finally{await app.close();}
});
