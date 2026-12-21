import { it, expect, vi } from 'vitest';
import { evalPredicate, requirementSatisfied, validateRecord } from './validation-rules.js';

it('uses compound preview conditions and requirements during the actual save',async () => {
  const rule = {
    condition: {and:[{field:'status',op:'eq',value:'WON'}, {field:'amount',op:'gte',value:1000}]},
    requirement: {requiredFields:['customFields.approver','expectedCloseDate']},
    errorMessage: 'Missing evidence',
  };
  const findMany = vi.fn().mockResolvedValue([rule]);
  const db = {validationRule:{findMany}} as unknown as Parameters<typeof validateRecord>[0];
  const check = (status:string, approver:string)=>validateRecord(db,'tenant','deal',
    {status,amount:'1250',expectedCloseDate:'2027-01-01',customFields:{approver}});
  expect((await check('OPEN','')).valid).toBe(true);
  expect((await check('WON','  ')).errors).toEqual(['Missing evidence']);
  expect((await check('WON','Manager')).valid).toBe(true);
  expect(findMany).toHaveBeenCalledWith({where:{tenantId:'tenant',objectType:'deal',isActive:true,deletedAt:null}});
});

it('retains legacy conditions and evaluates max-only limits, blank and non-finite values',()=>{
  expect(evalPredicate({field:'status',operator:'eq',value:'OPEN'},{status:'CLOSED'})).toBe(false);
  expect(evalPredicate({field:'amount',op:'eq',value:80},{amount:'80.00'})).toBe(true);
  const allowed=(amount:unknown)=>requirementSatisfied({field:'amount',rule:{max:80}},{amount});
  expect(allowed(80)).toBe(true);
  for (const amount of ['81', Infinity, ' ',null]) expect(allowed(amount)).toBe(false);
});
