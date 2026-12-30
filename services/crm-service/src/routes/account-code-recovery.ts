import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { callInternalService, PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { CrmPrisma } from '../prisma.js';
import { reserveAccountCode } from '../lib/account-code.js';
import { TOPICS } from '@nexus/kafka';
import { reviewedEdit } from '../lib/review-events.js';
import { recordFieldChanges } from '../lib/field-history.js';

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const reviewed = z.object({
  id: key, code: z.string().min(1).max(100), updatedAt: z.string().datetime(),
}).strict();
const requestSchema = z.discriminatedUnion('action', [
  z.object({action:z.literal('preview'),after:key.optional()}).strict(),
  z.object({action:z.literal('apply'),entries:z.array(reviewed).min(1).max(10)}).strict(),
]);
const confirmation = z.object({success:z.literal(true), data:z.object({
  entries:z.array(z.object({entityId:key,code:z.string()})).max(10),
})});

export function registerAccountCodeRecovery(app: FastifyInstance, prisma: CrmPrisma) {
  app.post('/accounts/code-recovery', {
    preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE),
  }, async (req, reply) => {
    reply.header('Cache-Control','no-store');
    const {tenantId,sub,roles} = req.user as JwtPayload;
    if (!tenantId || !sub || !roles?.includes('SUPER_ADMIN')) return reply.code(403).send({success:false});
    const input = requestSchema.safeParse(req.body);
    if (!input.success) return reply.code(400).send({success:false});
    const body = input.data;
    const apply = body.action === 'apply' ? body.entries : undefined;
    const after = body.action === 'preview' ? body.after : undefined;
    const conflict = () => reply.code(409).send({success:false,error:{
      code:'STALE_REVIEW', message:'The records or references changed. Review the group again.',
    }});
    const records = await prisma.account.findMany({
      where:{tenantId,deletedAt:null,archiveHeldAt:null,OR:[{code:null},{code:''}],
        ...(apply ? {id:{in:apply.map(e=>e.id)}} : after ? {id:{gt:after}} : {})},
      select:{id:true,name:true,code:true,updatedAt:true},orderBy:{id:'asc'},take:11,
    });
    if (apply && records.length !== apply.length) return conflict();
    const group = records.slice(0,10);
    const baseUrl = process.env.METADATA_SERVICE_URL;
    const unavailable = () => reply.code(503).send({success:false,error:{
      code:'REGISTER_UNAVAILABLE',message:'Could not verify account references. Retry the review.',
    }});
    if (!baseUrl) return unavailable();
    const codes = new Map<string,string>();
    if (group.length) {
      const result = confirmation.safeParse(await callInternalService({
        service:'metadata-service',baseUrl,tenantId,method:'POST',timeoutMs:3000,
        path:'/api/v1/internal/codes/ACCOUNT/reconcile',
        body:{tenantId,inspectAccountCodes:true,records:group.map(row=>({entityId:row.id}))},
      }).catch(()=>null));
      if (!result.success) return unavailable();
      for (const {entityId,code} of result.data.data.entries) {
        if (!group.some(row=>row.id===entityId) || codes.has(entityId)) return unavailable();
        if (code.trim() && code === code.trim() && code.length <= 100) codes.set(entityId,code);
      }
    }
    const assigned = codes.size ? await prisma.account.findMany({
      where:{tenantId,deletedAt:{},code:{in:[...codes.values()],mode:'insensitive'}},
      select:{code:true},
    }) : [];
    const used = new Set(assigned.map(row=>row.code?.toLowerCase()));
    const candidates = [...codes.values()].map(code=>code.toLowerCase());
    const entries = group.map(row=>{
      const code = codes.get(row.id);
      const duplicate = code && (used.has(code.toLowerCase()) ||
        candidates.filter(value=>value===code.toLowerCase()).length > 1);
      return {id:row.id,name:row.name,updatedAt:row.updatedAt.toISOString(),
        code:duplicate ? null : code ?? null,reason:duplicate?'conflict':code?null:'unavailable'};
    });
    if (!apply) return {success:true,data:{entries,after:records.length>10 ? group[9]!.id : null}};
    for (const item of apply) {
      const row = entries.find(e=>e.id===item.id);
      if (!row || row.code!==item.code || row.updatedAt!==item.updatedAt) return conflict();
    }
    // Stable order and the intake lock protect against overlapping repairs and new accounts.
    try {
      await prisma.$transaction(async tx=>{
        for (const row of group) {
          const code = await reserveAccountCode(tx,tenantId,codes.get(row.id)!);
          // Queue the event in this transaction, not in the generic post-write hook.
          const updated = await reviewedEdit.run({tenantId,module:'account',recordId:row.id},async()=>await tx.account.update({
            where:{id:row.id,tenantId,deletedAt:null,archiveHeldAt:null,code:row.code,updatedAt:row.updatedAt},
            data:{code},
          }));
          await tx.outboxMessage.create({data:{
            tenantId,topic:TOPICS.ACCOUNTS,eventType:'account.updated',key:row.id,aggregateId:row.id,
            headers:{tenantId,eventType:'account.updated',source:'crm-service'},
            payload:{id:row.id,accountId:row.id,name:updated.name,ownerId:updated.ownerId,code,changedFields:['code']},
          }});
          await recordFieldChanges(tx,tenantId,'account',row.id,{code:row.code},{code},sub);
        }
      });
    } catch (err) {
      if ((err as {code?:string}).code === 'P2025') return conflict();
      throw err;
    }
    return {success:true,data:{applied:group.length}};
  });
}
