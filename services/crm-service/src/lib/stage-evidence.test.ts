import { expect, it } from 'vitest';
import { requireStageEvidence } from './stage-evidence.js';

it('checks saved and proposed evidence including MEDDPICC and next steps', () => {
  const fields = ['meddicicData.economicBuyer', 'customFields.nextAction', 'contactIds'];
  const draft = { meddicicData: { economicBuyer: 'CFO' }, customFields: { nextAction: '  ' }, contactIds: [] };
  expect(() => requireStageEvidence(fields, draft)).toThrow(/customFields.nextAction, contactIds/);
  expect(() => requireStageEvidence(fields, {
    ...draft, contactIds: ['buyer'], customFields: { nextAction: 'Schedule a demo' },
  })).not.toThrow();
  expect(() => requireStageEvidence(['a','b'], { a: false, b: 0 })).not.toThrow();
  expect(() => requireStageEvidence(['toString'], {})).toThrow();
});
