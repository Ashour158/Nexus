import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runInTenantScope } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { AuthPrisma } from '../prisma.js';

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const link = z.object({ userId:key, deskUserId:key });
const config = z.array(z.object({
  tenantId:key, deskTenantId:key, departmentId:key, seats:z.number().int().positive(),
  url:z.string().url().refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.origin === value;
    } catch { return false; }
  }),
  agents:z.array(link).max(5000),
}));

// Both ends must be unique. No name or email based automatic enrollment.
export function workspaces() {
  try {
    const list = config.parse(JSON.parse(process.env.NEXUS_DESK_WORKSPACES || '[]'));
    for (const id of ['tenantId','deskTenantId'] as const) {
      if (new Set(list.map(w => w[id])).size !== list.length) return [];
    }
    for (const w of list) for (const id of ['userId','deskUserId'] as const) {
      if (new Set(w.agents.map(a => a[id])).size !== w.agents.length) return [];
    }
    return list;
  } catch { return []; }
}
type Space = ReturnType<typeof workspaces>[number];
type Pair = z.infer<typeof link>;
type Db = Pick<AuthPrisma,'serviceAgentGrant'|'user'>;
const identity = z.object({deskTenantId:key,deskUserId:key,deskEmail:z.string().email().max(320)});
function authorized(value: unknown) {
  const secret = process.env.DESK_AGENT_ACCESS_TOKEN;
  if (!secret || secret.length < 32 || typeof value !== 'string') return false;
  const a = Buffer.from(secret), b = Buffer.from(value);
  return a.length === b.length && timingSafeEqual(a,b);
}
const eligibility = (w:Space) => ({
  tenantId:w.tenantId, isActive:true, emailVerified:true, mustChangePassword:false,
  identitySyncPending:false, tenant:{isActive:true},
  profile:{is:{tenantId:w.tenantId, departmentId:w.departmentId,
    departmentRef:{is:{id:w.departmentId, tenantId:w.tenantId}}}},
});
function matches(w:Space,pair:Pair) {
  return {tenantId:w.tenantId,departmentId:w.departmentId,deskTenantId:w.deskTenantId,...pair};
}
async function state(db:Db,w:Space,pair:Pair,email?:string) {
  const employee = await db.user.findFirst({
    where:{...eligibility(w),id:pair.userId},select:{email:true},
  });
  if (!employee || (email && employee.email.toLowerCase() !== email.toLowerCase())) return 'none';
  const grant = await db.serviceAgentGrant.findFirst({where:{...matches(w,pair),revokedAt:null}});
  if (!grant || grant.invitedBy === pair.userId) return 'none';
  if (!grant.acceptedAt) return grant.expiresAt > new Date() ? 'pending' : 'none';
  // Refuse excess seats after a license reduction, oldest accepted seats first.
  const active = await db.serviceAgentGrant.findMany({
    where:{tenantId:w.tenantId,deskTenantId:w.deskTenantId,departmentId:w.departmentId,revokedAt:null,acceptedAt:{not:null}},
    take:w.seats, orderBy:[{acceptedAt:'asc'},{id:'asc'}],select:{id:true},
  });
  return active.some(a=>a.id===grant.id) ? {grantId:grant.id} : 'none';
}

export async function registerDeskAgentRoutes(app:FastifyInstance, db:AuthPrisma) {
  app.post('/api/v1/internal/desk/agent-access',async (req,reply)=>{
    reply.header('Cache-Control','no-store');
    if (!authorized(req.headers['x-service-token'])) return reply.code(401).send({success:false});
    const request = identity.safeParse(req.body);
    if(!request.success) return reply.code(400).send({success:false});
    const {deskTenantId,deskUserId,deskEmail}=request.data;
    const w=workspaces().find(x=>x.deskTenantId===deskTenantId);
    const pair=w?.agents.find(x=>x.deskUserId===deskUserId);
    const decision=w && pair ? await runInTenantScope({tenantId:w.tenantId},
      ()=>state(db,w,pair,deskEmail)) : 'none';
    return {success:true,data:{allowed:typeof decision==='object',deskTenantId,deskUserId,
      ...(typeof decision==='object'?decision:{})}};
  });
  app.get('/api/v1/service-workspace',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const jwt=req.user as JwtPayload;
    const w=workspaces().find(x=>x.tenantId===jwt.tenantId);
    const pair=w?.agents.find(x=>x.userId===jwt.sub);
    if(!w || !pair || !authorized(process.env.DESK_AGENT_ACCESS_TOKEN)) return {success:true,data:{status:'none'}};
    const status=await state(db,w,pair);
    return {success:true,data:typeof status==='object'?{status:'active',url:w.url+'/tickets'}:{status}};
  });
  app.get('/api/v1/service-workspace/agents',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const jwt=req.user as JwtPayload;
    if(!jwt.roles?.includes('SUPER_ADMIN')) return reply.code(403).send({success:false});
    const w=workspaces().find(x=>x.tenantId===jwt.tenantId);
    if(!w || !authorized(process.env.DESK_AGENT_ACCESS_TOKEN)) return {success:true,data:{configured:false}};
    const members=await db.user.findMany({where:{...eligibility(w),id:{in:w.agents.map(p=>p.userId),not:jwt.sub}},
      select:{id:true,firstName:true,lastName:true,email:true},orderBy:[{firstName:'asc'},{id:'asc'}]});
    const grants=await db.serviceAgentGrant.findMany({where:{tenantId:w.tenantId,revokedAt:null}});
    const byUser=new Map(grants.map(g=>[g.userId,g]));
    return {success:true,data:{configured:true,seats:w.seats,members:members.map(m=>{
      const g=byUser.get(m.id);
      const status=!g?'none':g.acceptedAt?'accepted':g.expiresAt>new Date()?'pending':'expired';
      return {...m,status};
    })}};
  });
  app.post('/api/v1/service-workspace',async(req,reply)=>{
    const jwt=req.user as JwtPayload;
    const parsed=z.object({action:z.enum(['invite','accept','revoke']),userId:key.optional()}).strict().safeParse(req.body);
    if(!parsed.success) return reply.code(400).send({success:false});
    const {action,userId}=parsed.data;
    const w=workspaces().find(x=>x.tenantId===jwt.tenantId);
    if(!w || !authorized(process.env.DESK_AGENT_ACCESS_TOKEN) ||
      (action==='accept' ? userId!==undefined : (!jwt.roles?.includes('SUPER_ADMIN') || userId===jwt.sub))) {
      return reply.code(403).send({success:false});
    }
    const pair=w.agents.find(x=>x.userId===(action==='accept'?jwt.sub:userId));
    if(!pair) return reply.code(403).send({success:false});
    const tenantId=w.tenantId;
    const ok=await db.$transaction(async tx=>{
      // Serialize the seat check, invitation and acceptance per tenant.
      await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
      const where={tenantId,userId:pair.userId};
      const now=new Date();
      if(action==='revoke') {
        if(!(await tx.serviceAgentGrant.updateMany({where:{tenantId,userId:pair.userId,revokedAt:null},data:{revokedAt:now}})).count) return false;
      } else {
        if(!await tx.user.findFirst({where:{...eligibility(w),id:pair.userId},select:{id:true}})) return false;
        if(action==='invite') {
          const occupied={tenantId,revokedAt:null,OR:[{acceptedAt:{not:null}},{expiresAt:{gt:now}}]};
          if(await tx.serviceAgentGrant.count({where:occupied})>=w.seats ||
             await tx.serviceAgentGrant.findFirst({where:{...occupied,...where}})) return false;
          const data={id:randomUUID(),...matches(w,pair),invitedBy:jwt.sub,invitedAt:now,acceptedAt:null,revokedAt:null,
            expiresAt:new Date(now.getTime()+7*86400000)};
          await tx.serviceAgentGrant.upsert({where:{tenantId_userId:where},create:data,update:data});
        } else {
          if(await tx.serviceAgentGrant.count({where:{tenantId,acceptedAt:{not:null},revokedAt:null}})>=w.seats) return false;
          const result=await tx.serviceAgentGrant.updateMany({
            where:{...matches(w,pair),tenantId,invitedBy:{not:jwt.sub},revokedAt:null,acceptedAt:null,expiresAt:{gt:now}},
            data:{acceptedAt:now},
          });
          if(result.count!==1) return false;
        }
      }
      await tx.auditLog.create({data:{tenantId,userId:jwt.sub,resource:'ServiceAgentGrant',
        resourceId:pair.userId,action:'desk.agent.'+action,newValue:{deskTenantId:w.deskTenantId,deskUserId:pair.deskUserId}}});
      return true;
    });
    if(!ok) return reply.code(409).send({success:false,error:{message:'Check invitation status, department and seat capacity.'}});
    return {success:true,data:{action}};
  });
}
