import { expect, it, vi } from 'vitest';
import { requireEditableInput } from '../write-guards.js';

it('checks explicit fields before adding defaults and rejects the entire restricted change', async () => {
  const findMany = vi.fn().mockResolvedValue([{field:'amount',canEdit:false}]);
  const prisma = {fieldPermission:{findMany}} as never;
  await expect(requireEditableInput(prisma, 'tenant', 'deal', ['SALES_REP'], {amount:0})).rejects.toThrow(/amount/);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{
    tenantId:'tenant',module:'deal',roleName:{in:['SALES_REP']},deletedAt:null,field:{in:['amount']},
  }}));
  findMany.mockResolvedValue([{field:'amount',canEdit:false},{field:'amount',canEdit:true}]);
  await expect(requireEditableInput(prisma,'tenant','deal',['SALES_REP','FINANCE'],{amount:20})).resolves.toBeUndefined();
  findMany.mockRejectedValue(new Error('policy unavailable'));
  await expect(requireEditableInput(prisma,'tenant','deal',['SALES_REP'],{amount:20})).rejects.toThrow('policy unavailable');
});
