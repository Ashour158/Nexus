import {executeJourneyStep} from '../engine/journey-steps.js';
import { advanceEnrollment } from './journey-engine.js';
import { it, expect, vi } from 'vitest';
import { createCommandJourneysService, validateJourney } from './command-journeys.service.js';

it('blocks empty or mismatched triggers on activation and direct status edits', async () => {
  const row = {entityType:'contact', entryTrigger:{}, status:'DRAFT', steps:[{id:'goal',type:'GOAL'}]};
  const commandJourney = { findFirst: vi.fn(async()=>row), update: vi.fn() };
  const service = createCommandJourneysService({commandJourney} as never, {} as never);
  await expect(service.activateJourney('tenant','j')).rejects.toThrow(/trigger/);
  await expect(service.updateJourney('tenant','j',{status:'ACTIVE',entryTrigger:{event:'deal.won'}})).rejects.toThrow(/trigger/);
  expect(commandJourney.update).not.toHaveBeenCalled();
  expect(()=>validateJourney('contact',{event:'campaign.enrolled'},row.steps,true)).not.toThrow();
});

it('rejects fabricated actions even when editing drafts', () => {
  expect(()=>validateJourney('contact',{},[{id:'a',type:'ACTION',config:{action:'made_up'}}],false)).toThrow(/action/);
});

it.each(['notify','unknown'])('runs stored action %s without turning a skip into success', async action => {
  const commandJourneyEnrollment = {
    findUnique: vi.fn().mockResolvedValue({id:'enrollment',tenantId:'tenant',status:'ACTIVE',context:{ownerId:'owner'},
      currentStepId:'first',journey:{id:'journey',status:'ACTIVE',steps:[{id:'first',type:'ACTION',config:{action}}]}}),
    update: vi.fn().mockResolvedValue({}), updateMany: vi.fn().mockResolvedValue({count:1}),
  };
  const producer = {publish:vi.fn().mockResolvedValue(undefined)};
  await advanceEnrollment({commandJourneyEnrollment} as never,producer as never,'enrollment',{warn:vi.fn()} as never);
  const emitted = producer.publish.mock.calls.map(([,event])=>event.type);
  if (action === 'notify') {
    expect(emitted).toContain('notification.requested');
    expect(emitted).toContain('journey.completed');
  } else {
    expect(emitted).toContain('journey.failed');
    expect(emitted).not.toContain('journey.completed');
  }
});

it('requires real forward branches and validates wait durations before activation',()=>{
  const active=(branches:unknown[], delayHours=1)=>validateJourney('deal',{event:'deal.created'},[
    {id:'a',type:'BRANCH',branches},{id:'b',type:'WAIT',config:{delayHours}},{id:'c',type:'EXIT'}
  ],true);
  const rule={condition:{field:'amount',operator:'gte',value:500},nextStepId:'b'};
  const other={condition:'default',nextStepId:'c'};
  expect(()=>active([rule,other])).not.toThrow();
  expect(()=>active([])).toThrow(/branch/);
  expect(()=>active([{...rule,nextStepId:'a'}])).toThrow(/later/);
  expect(()=>active([{...rule,condition:{}}])).toThrow(/field/);
  expect(()=>active([rule,other,other])).toThrow(/fallback/);
  expect(()=>active([rule],0)).toThrow(/duration/);
});

it('routes numeric CRM fields from the form and uses the explicit fallback on missing data',async()=>{
  const run=(context:Record<string,unknown>)=>executeJourneyStep({id:'start',type:'BRANCH',branches:[
    {condition:{field:'amount',operator:'eq',value:'300'},nextStepId:'match'},
    {condition:'default',nextStepId:'other'}]},context,{} as never);
  expect((await run({amount:300})).nextStepId).toBe('match');
  expect((await run({})).nextStepId).toBe('other');
  expect((await run({amount:301})).nextStepId).toBe('other');
});
