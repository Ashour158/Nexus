// Disposable PostgreSQL only. No broker, mail provider or vendor credentials needed.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { PrismaClient as CRM } from '../../../node_modules/.prisma/crm-client/index.js';
import { PrismaClient as Campaign } from '../../../node_modules/.prisma/campaign-client/index.js';
import { PrismaClient as Comm } from '../../../node_modules/.prisma/comm-client/index.js';
import { registerConsentRoutes } from '../../crm-service/src/routes/consent.routes.js';
import { registerInternalReportingRoutes } from '../../crm-service/src/routes/internal-reporting.routes.js';
import { createEngagementService } from '../../campaign-service/src/services/engagement.service.js';
import { createCampaignsService } from '../../campaign-service/src/services/campaigns.service.js';
import { createMembersService } from '../../campaign-service/src/services/members.service.js';
import { registerMembersRoutes } from '../../campaign-service/src/routes/members.routes.js';
import { acceptCampaign } from '../src/consumers/campaign.consumer.js';
import { createOutboxService } from '../src/services/outbox.service.js';

async function main() {
  for (const key of ['CRM_DATABASE_URL','CAMPAIGN_DATABASE_URL','COMM_DATABASE_URL']) {
    const url = new URL(process.env[key]!);
    assert.equal(url.hostname, '127.0.0.1');
    assert.match(url.pathname, /^\/(desk_test|qa_[a-z0-9_]+)$/);
    assert.equal(url.search,'');
  }
  Object.assign(process.env,{ INTERNAL_SERVICE_TOKEN: randomUUID() });
  const tenantId = randomUUID();
  const crm = new CRM(), campaigns = new Campaign(), comm = new Comm();
  const marketing = Fastify(), registry = Fastify();
  const operator = Fastify();
  operator.addHook('onRequest', async request => {
    Object.assign(request, { user: { tenantId, sub: 'pilot', permissions: ['contacts:read', 'marketing-consent:withdraw'] } });
  });
  await registerConsentRoutes(operator, crm as never);
  const offline = { publish: async () => { throw new Error('Isolated test'); } } as never;
  const delivered: string[] = [];
  const sink = { send: async (input: { to: string }) => { delivered.push(input.to); } };
  const worker = createOutboxService(comm, sink as never, {} as never);
  try {
    await registerMembersRoutes(marketing, createMembersService(campaigns, offline));
    await registerInternalReportingRoutes(registry, crm as never);
    process.env.CAMPAIGN_SERVICE_URL = await marketing.listen({ host: '127.0.0.1', port: 0 });
    process.env.CRM_SERVICE_URL = await registry.listen({ host: '127.0.0.1', port: 0 });
    const account = await crm.account.create({data:{tenantId,ownerId:'pilot',name:'Consent pilot'}});
    const contacts = await Promise.all(['allowed','revoked','unsubscribed'].map(firstName =>
      crm.contact.create({ data: {
        tenantId, accountId:account.id, ownerId:'pilot', firstName, lastName:'Pilot',
        email: firstName + '@example.test', doNotEmail:false,
        consents: {create:{tenantId,channel:'EMAIL',status:'GRANTED',grantedAt:new Date(),source:'pilot'}},
      }})));
    const campaign = await campaigns.campaign.create({data:{
      tenantId, name:'Consent handoff', ownerId:'pilot', tags:[], subject:'Offer', contentHtml:'Offer details',
      members:{create:contacts.map(c=>({tenantId,entityType:'CONTACT',entityId:c.id,email:c.email!}))},
    }});
    const result = await createCampaignsService(campaigns,offline).send(tenantId,campaign.id);
    assert.equal(result.requested,3);
    const intents = await campaigns.outboxMessage.findMany({where:{tenantId,eventType:'campaign.send.requested'}});
    assert.equal(intents.length,3);
    const deliver = async () => {
      for (const row of intents) await acceptCampaign(comm,tenantId,row.payload);
    };
    await deliver();
    assert.equal(await comm.commOutbox.count({where:{tenantId,status:'QUEUED'}}),3);
    const contactId = contacts[1]!.id;
    const path = '/api/v1/contacts/' + contactId + '/consents';
    assert.equal((await operator.inject({ method: 'DELETE', url: path + '/EMAIL' })).statusCode, 403);
    for (let i = 0; i < 2; i++) {
      assert.equal((await operator.inject({ method: 'DELETE', url: path + '/MARKETING' })).statusCode, 200);
    }
    const evidence = await crm.fieldChangeLog.findMany({ where: { tenantId, objectId: contactId } });
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]!.changedBy, 'pilot');
    const decisions = await operator.inject({ method: 'GET', url: path });
    assert.equal(decisions.statusCode, 200);
    const choice = decisions.json().data.find((item: { channel: string }) => item.channel === 'MARKETING');
    assert.equal(choice.status, 'WITHDRAWN');
    assert.equal(choice.source, 'MANUAL');
    assert.equal(choice.withdrawnAt, evidence[0]!.changedAt.toISOString());
    const engagement = createEngagementService(campaigns);
    const member = await campaigns.campaignMember.findFirstOrThrow({where:{tenantId,entityId:contacts[2]!.id}});
    await engagement.handleEmailEvent('email.unsubscribed',{tenantId,payload:{memberId:member.id}});
    await worker.processQueue(tenantId);
    await deliver();
    await worker.processQueue(tenantId);
    const rows = await comm.commOutbox.findMany({where:{tenantId},select:{to:true,status:true}});
    assert.deepEqual(Object.fromEntries(rows.map(r=>[r.to,r.status])), {
      'allowed@example.test':'SENT','revoked@example.test':'SUPPRESSED','unsubscribed@example.test':'SUPPRESSED',
    });
    assert.deepEqual(delivered,['allowed@example.test']);
    const receipts = await comm.outboxMessage.findMany({where:{tenantId,eventType:'campaign.delivery.recorded'}});
    assert.equal(receipts.length,3);
    for (const receipt of [...receipts,...receipts]) await engagement.handleReceipt(receipt);
    assert.equal(await campaigns.campaignEvent.count({where:{tenantId,type:'delivery.suppressed'}}),2);
    assert.equal(await campaigns.campaignEvent.count({where:{tenantId,type:'email.sent'}}),1);
    assert.equal(await campaigns.campaignMember.count({where:{tenantId}}),3);
    assert.equal(await campaigns.campaignMember.count({where:{tenantId,status:'SENT'}}),1);
    assert.equal(await crm.contact.count({where:{tenantId}}),3);
    await comm.commOutbox.create({ data: { tenantId, channel: 'EMAIL', entityType: 'TICKET',
      entityId: 'requested-support', to: 'revoked@example.test', subject: 'Support reply', body: 'Your requested update' } });
    await worker.processQueue(tenantId);
    assert.deepEqual(delivered, ['allowed@example.test', 'revoked@example.test']);
    console.log('PASS two marketing suppressions, one allowed campaign, one requested service reply, no duplicate');
  } finally {
    await Promise.all([registry.close(),marketing.close(),operator.close()]);
    await comm.commOutbox.deleteMany({where:{tenantId}});
    await comm.outboxMessage.deleteMany({where:{tenantId}});
    await campaigns.outboxMessage.deleteMany({where:{tenantId}});
    await campaigns.campaignEvent.deleteMany({where:{tenantId}});
    await campaigns.campaignMember.deleteMany({where:{tenantId}});
    await campaigns.campaign.deleteMany({where:{tenantId}});
    await crm.fieldChangeLog.deleteMany({where:{tenantId}});
    await crm.consentRecord.deleteMany({where:{tenantId}});
    await crm.contact.deleteMany({where:{tenantId}});
    await crm.account.deleteMany({where:{tenantId}});
    await Promise.all([crm.$disconnect(),campaigns.$disconnect(),comm.$disconnect()]);
  }
}
main().then(()=>process.exit(0)).catch(error=>{
  console.error('Consent acceptance failed', error.code || error.name);
  process.exit(1);
});
