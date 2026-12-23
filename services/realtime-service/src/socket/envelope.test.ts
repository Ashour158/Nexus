import {expect,it} from 'vitest';
import {buildEnvelope} from './envelope.js';

it.each(['deals','notifications','activities','quotes'] as const)('sends only %s invalidations', module => {
  const payload={amount:476123,description:'Amount: 476123',customFields:{old:476123}};
  const envelope=buildEnvelope(module,{type:'deal.created',tenantId:'t',payload},'record');
  expect(envelope).toMatchObject({module,recordId:'record',tenantId:'t',payload:{}});
  expect(JSON.stringify(envelope)).not.toContain('476123');
  expect(payload.amount).toBe(476123);
});
