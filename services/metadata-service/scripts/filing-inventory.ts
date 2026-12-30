import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { PrismaClient as Crm } from '../../../node_modules/.prisma/crm-client/index.js';
import { PrismaClient as Metadata } from '../../../node_modules/.prisma/metadata-client/index.js';
import { PrismaClient as Finance } from '../../../node_modules/.prisma/finance-client/index.js';
import { PrismaClient as Billing } from '../../../node_modules/.prisma/billing-client/index.js';
import { PrismaClient as Ticket } from '../../../node_modules/.prisma/ticket-client/index.js';
import { PrismaClient as Campaign } from '../../../node_modules/.prisma/campaign-client/index.js';
import { PrismaClient as Workflow } from '../../../node_modules/.prisma/workflow-client/index.js';
import { createTenantScopedClient, runInTenantScope, registerReferenceRepair } from '@nexus/service-utils';
import { registerCodingRoutes } from '../src/routes/coding.routes.js';

// Synthetic local fixture only. Supply each service URL for a disposable database
// with its Prisma schema and RLS enabled for the restricted filing role.
for(const name of ['crm','metadata','finance','ticket','workflow','campaign','billing']) {
  const uri=new URL(process.env[name.toUpperCase()+'_DATABASE_URL']!);
  assert.equal(uri.hostname,'127.0.0.1');
  assert.equal(uri.port,'56444');
  assert.equal(uri.username,'filing');
  assert.equal(uri.pathname,'/qa44_'+name);
}
const raw=new Metadata();
const metadata=createTenantScopedClient(raw);
const crm=createTenantScopedClient(new Crm());
const finance=createTenantScopedClient(new Finance());
const workflow=createTenantScopedClient(new Workflow());
const billing=createTenantScopedClient(new Billing());
const ticket=createTenantScopedClient(new Ticket());
const campaign=createTenantScopedClient(new Campaign());
const id=randomUUID(), tenantId=id, other=randomUUID(), ownerId='pilot-user';
const org={tenantId}, actor={...org,ownerId}, row={...actor,id,name:'Pilot'};
const use=<T>(fn:()=>T)=>runInTenantScope(org,fn);
const base=Fastify();
let role='SUPER_ADMIN';
const bind=async(request:object)=>{Object.assign(request,{user:{tenantId,sub:ownerId,roles:[role],permissions:['*']}});};
base.addHook('onRequest',bind);
const sources=[
  ['crm',crm,['ACCOUNT','CONTACT','LEAD','DEAL','ACTIVITY','TASK']],
  ['finance',finance,['PRODUCT','RFQ','QUOTE','ORDER','INVOICE','CONTRACT','FINANCE_SUBSCRIPTION','PRODUCT_KIT','VENDOR','DISCOUNT_REQUEST','PAYMENT','COMMISSION','INVOICE_CREDIT']],
  ['ticket',ticket,['TICKET']],
  ['campaign',campaign,['CAMPAIGN','SEGMENT','JOURNEY']],
  ['workflow',workflow,['WORKFLOW','WORKFLOW_JOURNEY','COMMAND_JOURNEY','AUTOMATION_RULE']],
  ['billing',billing,['SUBSCRIPTION']],
] as const;
try {
  await registerCodingRoutes(base,metadata as never);
  const origin=await base.listen({host:'127.0.0.1',port:0});
  const info=await raw.$queryRaw<Array<{restricted:boolean}>>`SELECT NOT rolsuper AND NOT rolbypassrls AS restricted FROM pg_roles WHERE rolname=current_user`;
  assert.equal(info[0]?.restricted,true);
  await use(async()=>{
    await crm.account.create({data:row});
    await crm.account.createMany({data:[
      {...actor,name:'Held',archiveHeldAt:new Date()},
      {...actor,name:'Removed',deletedAt:new Date()},
    ]});
    await crm.contact.create({data:{...actor,id,accountId:id,firstName:'Employee',lastName:'One'}});
    await crm.lead.create({data:{...actor,id,firstName:'Employee',lastName:'Two'}});
    await crm.pipeline.create({data:{...org,id,name:'Pilot'}});
    await crm.stage.create({data:{...org,id,name:'Open',pipelineId:id,order:1}});
    await crm.deal.create({data:{...row,accountId:id,pipelineId:id,stageId:id}});
    await crm.activity.createMany({data:[{...actor,id,subject:'Call',type:'CALL'},{...actor,subject:'Task',type:'TASK'}]});
    await finance.product.create({data:{...org,id,name:'Component',sku:'SKU-1',listPrice:250}});
    await finance.productKit.create({data:{...org,id,name:'Kit',sku:'KIT-1',listPrice:500}});
    await finance.vendor.create({data:{...org,id,name:'Supplier',code:'V-1'}});
    await finance.rFQ.create({data:{...actor,id,rfqNumber:'RFQ-1',title:'Request'}});
    await finance.quote.create({data:{...row,dealId:id,accountId:id,quoteNumber:'Q-44'}});
    await finance.discountRequest.create({data:{...org,id,quoteId:id,requestedById:ownerId,
      reasonCode:'COMPETITIVE_MATCH',reasonLabel:'Pilot',requestedDiscountPercent:5,requestedDiscountAmount:1,winningProbabilityIfApproved:90}});
    await finance.salesOrder.create({data:{...row,accountId:id,orderNumber:'O-1'}});
    await finance.contract.create({data:{...row,accountId:id,contractNumber:'C-1',totalValue:500}});
    await finance.subscription.create({data:{...org,id,accountId:id,productId:id,planName:'Plan',unitPrice:10,mrr:10,arr:120,startDate:new Date()}});
    await finance.invoice.create({data:{...org,id,accountId:id,invoiceNumber:'I-1',subtotal:500,total:500}});
    await finance.invoiceCredit.create({data:{...org,id,invoiceId:id,reference:'CR-1',lineIndex:1,currency:'USD',
      netAmount:10,taxAmount:0,amount:10,reason:'Correction',actorId:ownerId}});
    await finance.payment.create({data:{...org,id,amount:490,method:'BANK_TRANSFER'}});
    await finance.commissionRecord.create({data:{...org,id,userId:ownerId,planId:id,type:'DEAL_CLOSED',
      baseAmount:490,rate:.1,amount:49,finalAmount:49,period:'2026-12'}});
    await billing.plan.create({data:{...org,id,name:'Platform',amount:33}});
    await billing.subscription.create({data:{...org,id,planId:id,customerId:id,currentPeriodStart:new Date(),currentPeriodEnd:new Date(Date.now()+86400000)}});
    await campaign.campaign.create({data:row});
    await campaign.segment.create({data:{...row,module:'ACCOUNT',definition:{}}});
    await campaign.marketingJourney.create({data:{...org,id,name:'Journey',campaignId:id,workflowJourneyId:id}});
    await workflow.workflowTemplate.create({data:{...org,id,name:'Example',nodes:[],edges:[],trigger:'event'}});
    await workflow.journey.create({data:{...org,id,name:'Campaign flow',nodes:[],edges:[],entryTrigger:'MANUAL'}});
    await workflow.commandJourney.create({data:{...org,id,name:'Command flow',entityType:'lead'}});
    await workflow.automationRule.create({data:{...org,id,name:'Automation',module:'deal',triggerEvent:'deal.created',createdBy:ownerId}});
    await ticket.ticket.create({data:{...org,id,subject:'Support',number:'T-1'}});
  });
  await runInTenantScope({tenantId:other},async()=>{
    await crm.account.create({data:{tenantId:other,ownerId,name:'Invisible'}});
    assert.equal(await crm.account.count({where:{tenantId}}),0);
  });
  console.log('PASS restricted fixture and tenant boundaries');
  await use(async()=>{
    const create=await base.inject({method:'POST',url:'/api/v1/coding-rules',payload:{
      entityType:'QUOTE',name:'Daily',prefix:'F',separator:'-',nextSequence:90,pattern:'{PREFIX}{YYYY}{MM}{DD}{SEQ:6}',resetPolicy:'DAILY',
    }});
    assert.equal(create.statusCode,201);
    for(const [name,source,types] of sources) {
      const service=Fastify();
      try {
        service.addHook('onRequest',bind);
        // Keep the background worker off so it cannot preempt this interactive review.
        delete process.env.METADATA_SERVICE_URL;
        registerReferenceRepair(service,name+'-service',source);
        process.env.METADATA_SERVICE_URL=origin;
        for(const entityType of types) {
          const inspect=()=>service.inject({method:'GET',url:'/api/v1/settings/reference-repair?entityType='+entityType+'&inspect=filings'});
          const apply=()=>service.inject({method:'POST',url:'/api/v1/settings/reference-repair',payload:{entityType}});
          role='ADMIN';
          assert.equal((await inspect()).statusCode,403);
          assert.equal((await apply()).statusCode,403);
          role='SUPER_ADMIN';
          const response=await inspect();
          assert.equal(response.statusCode,200,'inventory failed for '+entityType);
          const found=response.json().data.entries;
          assert.equal(found.length,entityType==='ACCOUNT'?3:1,entityType);
          assert(found.every((r:{status:string})=>r.status==='missing'));
          if(entityType==='ACCOUNT')assert.deepEqual(found.map((r:{source:string})=>r.source).sort(),['active','archived','held']);
          assert.equal(await metadata.codingAllocationLog.count({where:{tenantId,entityType}}),0);
          const results=await Promise.all([apply(),apply()]);
          for(const replay of results) assert.equal(replay.json().data?.checked,1,'Incorrect filing count '+entityType);
          const rows=await metadata.codingAllocationLog.findMany({where:{tenantId,entityType}});
          assert.equal(rows.length,1,entityType);
          const fresh=(await inspect()).json().data.entries;
          const current=fresh.find((r:{source:string})=>r.source==='active');
          assert.equal(current.status,entityType==='ACCOUNT'?'uncoded':'matched',entityType);
          assert.equal(current.code,rows[0]!.code);
          if(entityType==='QUOTE') {
            assert.match(current.code,/^F-\d{4}-\d{2}-\d{2}-00009[01]$/);
            await finance.quote.update({where:{id},data:{quoteNumber:'Q-45'}});
            assert.equal((await inspect()).json().data.entries[0].status,'changed');
            const url='/api/v1/coding-rules/register/records/'+rows[0]!.id;
            const move=(archive:boolean)=>base.inject({method:'PATCH',url,payload:{archive}});
            role='ADMIN';assert.equal((await move(true)).statusCode,403);
            role='SUPER_ADMIN';assert.equal((await move(true)).statusCode,200);
            assert.equal((await move(true)).statusCode,409);
            assert.equal((await apply()).statusCode,200);
            assert.equal((await inspect()).json().data.entries[0].status,'archived');
            assert.equal((await move(false)).statusCode,200);
            const retained=await metadata.codingAllocationLog.findFirstOrThrow({where:{tenantId,entityType}});
            assert.equal(retained.sourceCode,'Q-44');assert.equal(retained.code,current.code);
            assert.equal((await finance.quote.findFirstOrThrow({where:{id}})).quoteNumber,'Q-45');
          }
        }
        console.log('PASS',name,types.length,'source types');
      } finally {await service.close();}
    }
    const rows=await metadata.codingAllocationLog.findMany({where:{tenantId}});
    assert.equal(rows.length,28);
    assert.equal(new Set(rows.map(item=>item.code)).size,28);
  });
  assert.equal(await raw.codingAllocationLog.count(),0);
  console.log('PASS 28 types, concurrent replay, holds, archived sources, change detection, daily numbering and role-only restore');
} finally {
  await base.close();
  for(const [,source] of sources)await source.$disconnect();
  await raw.$disconnect();
}
