import { expect, it } from 'vitest';
import { ConvertLeadSchema, CreateDealSchema } from '@nexus/validation';
import { DEFAULT_WORKSPACE_SPEC } from '../services/workspace-provision.service.js';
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

it('supports both validated deal creation and conversion against the signup stage', () => {
  const id = 'c123456789012345678901234';
  const expectedCloseDate = '2027-02-01T00:00:00.000Z';
  const create = CreateDealSchema.parse({name:'Pilot', pipelineId:id,stageId:id,ownerId:id,accountId:id,amount:50,currency:'USD',expectedCloseDate});
  const convert = ConvertLeadSchema.parse({createDeal:true,pipelineId:id,stageId:id,dealAmount:50,expectedCloseDate});
  const first = DEFAULT_WORKSPACE_SPEC.pipeline.stages[0]!;
  expect(() => requireStageEvidence(first.requiredFields, create)).not.toThrow();
  expect(() => requireStageEvidence(first.requiredFields, {amount:convert.dealAmount,expectedCloseDate:convert.expectedCloseDate})).not.toThrow();
  expect(() => requireStageEvidence(first.requiredFields, {amount:50})).toThrow(/expectedCloseDate/);
  expect(DEFAULT_WORKSPACE_SPEC.samples).toBeUndefined();
});
