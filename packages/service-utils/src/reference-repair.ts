import type { FastifyInstance } from 'fastify';
import { PERMISSIONS, requirePermission } from './rbac.js';
import { recordSources, registerReference } from './record-reference.js';

const overrides = new Map([['TASK','activity'],['ORDER','salesOrder'],['RFQ','rFQ'],['WORKFLOW','workflowTemplate']]);
type Reader = {findMany(query: unknown): Promise<Array<Record<string,string>>>};
const key = /^[a-zA-Z0-9_-]{1,160}$/;

// Replay only the authenticated tenant's committed identities, including imported records.
// The register enforces uniqueness by tenant, kind and id and never unarchives on replay.
export function registerReferenceRepair(app: FastifyInstance, service: string, scoped: object) {
  const sources = Object.values(recordSources.get(service) ?? {});
  app.post('/api/v1/settings/reference-repair', {
    preHandler:requirePermission(PERMISSIONS.SETTINGS.UPDATE),
  }, async (req,reply)=>{
    const user=req.user as {tenantId?:string;sub?:string;roles?:string[]};
    if (!user?.tenantId || !user.sub || !user.roles?.includes('SUPER_ADMIN')) {
      return reply.code(403).send({success:false});
    }
    const body=req.body as {entityType?:string;after?:string};
    const source=sources.find(([kind])=>kind===body?.entityType);
    if (!source || (body.after!==undefined && (typeof body.after!=='string' || !key.test(body.after)))) {
      return reply.code(400).send({success:false});
    }
    const [entityType,field]=source;
    const url=process.env.METADATA_SERVICE_URL;
    const model=overrides.get(entityType) ?? entityType.toLowerCase();
    const reader=(scoped as Record<string,Reader>)[model];
    if(!url || !reader) return reply.code(503).send({success:false});
    const {tenantId,sub:actorId}=user;
    const rows=await reader.findMany({
      where:{tenantId,...(body.after ? {id:{gt:body.after}} : {}),
        ...(entityType==='TASK'?{type:'TASK'}:entityType==='ACTIVITY'?{type:{not:'TASK'}}:{})},
      orderBy:{id:'asc'},take:11,select:{id:true,...(field?{[field]:true}:{})},
    });
    let checked=0;
    for(const row of rows.slice(0,10)){
      if(!row.id || !key.test(row.id)) return reply.code(409).send({success:false});
      try {
        await registerReference(url,{tenantId,actorId,entityType,entityId:row.id,sourceCode:field?row[field]||undefined:undefined});
        checked++;
      } catch {
        req.log.warn({entityType,checked},'Filing reconciliation paused');
        return reply.code(503).send({success:false});
      }
    }
    return {success:true,data:{checked,after:rows.length>10?rows[9]!.id:null}};
  });
}
