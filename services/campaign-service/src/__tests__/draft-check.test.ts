import { it,expect,vi } from 'vitest';
import { createCampaignsService } from '../services/campaigns.service.js';

it('lets a draft be completed and previewed without dispatch and refuses incomplete schedules', async()=>{
  let row = { id:'a', tenantId:'t', type:'EMAIL', status:'DRAFT', scheduledAt:new Date(Date.now()+3600000),
    subject:'', contentHtml:'', _count:{members:0} };
  const db = {
    campaign:{findFirst:vi.fn(async()=>row), update:vi.fn(async({data})=>row={...row,...data})},
    campaignMember:{findFirst:vi.fn(async()=>null)},
    outboxMessage:{createMany:vi.fn()},
  };
  const svc=createCampaignsService(db as never,{publish:vi.fn()} as never);
  await expect(svc.changeStatus('t','a','SCHEDULED')).rejects.toThrow(/subject/);
  await svc.update('t','a',{subject:'Trial',contentHtml:'<p>Hello</p>'});
  expect(await svc.get('t','a')).toMatchObject({subject:'Trial',contentHtml:'<p>Hello</p>',memberCount:0});
  await expect(svc.changeStatus('t','a','SCHEDULED')).rejects.toThrow(/audience/);
  row.status='RUNNING';
  await expect(svc.update('t','a',{subject:'Changed'})).rejects.toThrow(/draft/);
  expect(db.outboxMessage.createMany).not.toHaveBeenCalled();
});