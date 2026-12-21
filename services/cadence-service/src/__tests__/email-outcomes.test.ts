import { it, expect } from 'vitest';
import { emailOutcomes } from '../services/email-outcomes.js';

it('reconciles each email exactly once without turning a manual completion or queued message into a receipt', () => {
  const states = ['SENT','DELIVERED','BOUNCED','FAILED','SUPPRESSED','HELD','QUEUED'];
  const events = states.map(id => ({ id, stepType: 'EMAIL', status: 'EXECUTED', result: 'queued:recipient' }));
  const manual = { id: 'manual', stepType: 'EMAIL', status: 'EXECUTED', result: null };
  expect(emailOutcomes([{ ...manual, status: 'AWAITING_REP', result: 'mailbox:bound' }], new Map()))
    .toMatchObject({ accepted: 1, pending: 0 });
  const counts = emailOutcomes([...events, manual, { ...manual, id: 'optout', status: 'SKIPPED', result: 'contact opted out of email' },
    { ...manual, id: 'missing', result: 'queued:missing' }, { ...manual, stepType: 'SMS' }], new Map(states.map(k => [k,k])));
  expect(counts).toEqual({ reported: 1, accepted: 1, delivered: 1, bounced: 1, suppressed: 2, failed: 1,
    held: 1, queued: 1, unknown: 1, pending: 0, skipped: 0 });
});
