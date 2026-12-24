import { describe, expect, it } from 'vitest';
import { executeJourneyStep } from './journey-steps.js';
import { handleNotifyNode } from './nodes/notify.node.js';
import { eventLink } from './nodes/automation-target.js';

const exec = { tenantId:'t', workflowId:'w', executionId:'e', simulate:true,
  triggerPayload:{dealId:'d', ownerId:'rep', name:'North'} };

describe('automation editor contracts', () => {
  it('stops a false condition before the next step and accepts a boolean comparison', async () => {
    const step = {id:'gate', type:'CONDITION', config:{field:'gdprConsent',equals:'false'}, nextStepId:'send'} as const;
    await expect(executeJourneyStep(step,{gdprConsent:true},exec)).resolves.toMatchObject({terminal:'EXITED',nextStepId:null});
    await expect(executeJourneyStep(step,{gdprConsent:false},exec)).resolves.toMatchObject({nextStepId:'send'});
    await expect(executeJourneyStep(step,{},exec)).resolves.toMatchObject({terminal:'EXITED'});
  });
  it('uses explicit recipient, message and record link',async()=>{
    const result = await handleNotifyNode({id:'n',type:'NOTIFY',config:{
      recipient:'manager', message:'Follow up on {{trigger.name}}',
    }},exec);
    expect(result.output).toMatchObject({wouldPublish:{event:{payload:{
      recipientId:'manager',body:'Follow up on North',actionUrl:'/deals/d',
    }}}});
    expect(eventLink({entityType:'contact',entityId:'c'})).toMatchObject({actionUrl:'/contacts/c'});
  });
});
