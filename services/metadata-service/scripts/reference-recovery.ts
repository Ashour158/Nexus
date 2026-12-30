import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { PrismaClient as Crm } from '../../../node_modules/.prisma/crm-client/index.js';
import { PrismaClient as Metadata } from '../../../node_modules/.prisma/metadata-client/index.js';
import { currentInternalServiceToken, referenceScanner } from '@nexus/service-utils';
import { registerCodingRoutes } from '../src/routes/coding.routes.js';

// Local fixture databases only. Simulate a committed bulk import while Metadata is unavailable.
for (const name of ['CRM','METADATA']) {
  const url = new URL(process.env[name + '_DATABASE_URL']!);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.pathname,'/qa40_' + name.toLowerCase());
}
assert.ok(currentInternalServiceToken(), 'Set a temporary internal service token for this drill');
const crm = new Crm();
const metadata = new Metadata();
const app = Fastify();
const tenantId = randomUUID(), other = randomUUID();
let offline = true;
app.addHook('onRequest',async (_, reply) => {
  if (offline) return reply.code(503).send({success:false});
});
try {
  await registerCodingRoutes(app,metadata as never);
  const url = await app.listen({host:'127.0.0.1',port:0});
  await crm.activity.createMany({data:[tenantId,other].flatMap(id =>
    Array.from({length:52},(_,i)=>({tenantId:id,ownerId:'actor',type:'TASK' as const,subject:'Imported task '+i})))});
  const scanner = referenceScanner('crm-service',crm,url);
  scanner.observe(tenantId,100);
  for(let i=0;i<6;i++) await scanner.tick(100);
  assert.equal(scanner.status(tenantId,'TASK').retrying,true);
  assert.equal(await metadata.codingAllocationLog.count({where:{tenantId}}),0);
  offline=false;
  await scanner.tick(5200);
  await scanner.tick(5201);
  const logs=await metadata.codingAllocationLog.findMany({where:{tenantId,entityType:'TASK'}});
  assert.equal(new Set(logs.map(log=>log.code)).size,52);
  assert.equal(await metadata.codingAllocationLog.count({where:{tenantId:other}}),0);
  const first=logs[0]!;
  await metadata.codingAllocationLog.updateMany({where:{tenantId,id:first.id},data:{archivedAt:new Date()}});
  // Restart without the in-memory cursor and run two competing recovery workers.
  await Promise.all([1,2].map(async()=>{
    const worker=referenceScanner('crm-service',crm,url);
    worker.observe(tenantId,0);
    for(let i=0;i<7;i++) await worker.tick(i);
    assert.equal(worker.status(tenantId,'TASK').completed,6);
  }));
  assert.equal(await metadata.codingAllocationLog.count({where:{tenantId}}),52);
  assert.equal(await metadata.codingAllocationLog.count({where:{tenantId,id:first.id,code:first.code,archivedAt:{not:null}}}),1);
  const restarted=referenceScanner('crm-service',crm,url);
  assert.equal(await restarted.discover(),true);
  for(let i=0;i<14;i++) await restarted.tick();
  assert.equal(await metadata.codingAllocationLog.count({where:{tenantId:other}}),52);
  console.log('PASS unattended tenant discovery after restart');
  console.log('PASS 52 task references after outage, tenant isolation, competing replays and archive preservation');
} finally {
  await app.close();
  for(const id of [tenantId,other]){
    await crm.activity.deleteMany({where:{tenantId:id}});
    await metadata.codingAllocationLog.deleteMany({where:{tenantId:id}});
    await metadata.codingSequence.deleteMany({where:{tenantId:id}});
  }
  await crm.$disconnect();
  await metadata.$disconnect();
}
