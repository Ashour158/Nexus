import { expect, it, vi } from 'vitest';
import { validateRuleFields } from './validation-rules.routes.js';
import type { CrmPrisma } from '../prisma.js';

it('checks nested predicates and requirements against the tenant and module field definitions',async () => {
  const findMany = vi.fn(async () => [{apiKey:'region'}]);
  const db = {customFieldDefinition:{findMany}} as unknown as CrmPrisma;
  const check = (field:string) => validateRuleFields(db,'alpha','deal',{and:[{not:{field}}]}, {requiredFields:['amount']});
  await expect(check('closeDate')).rejects.toThrow('Unknown deal field');
  await expect(check('expectedCloseDate')).resolves.toBeUndefined();
  await expect(check('customFields.region')).resolves.toBeUndefined();
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{
    tenantId:'alpha',entityType:'deal',apiKey:{in:['region']},isActive:true,deletedAt:null,
  }}));
  await expect(check('customFields.missing')).rejects.toThrow('Unknown deal custom field');
  await expect(validateRuleFields(db,'alpha','lead',{}, {requiredFields:['missing']})).rejects.toThrow();
});
