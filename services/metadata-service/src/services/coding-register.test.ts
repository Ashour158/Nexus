import { expect, it, vi } from 'vitest';
import { createCodingService } from './coding.service.js';

it('registers once per tenant and record, preserving the original source number on replay',async () => {
  const create=vi.fn(async ({data})=>data);
  const findFirst=vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({code:'QUOTE-000001'});
  const db={ codingSequence:{upsert:vi.fn().mockResolvedValue({nextValue:2})},
    codingAllocationLog:{findFirst,create}, codingRule:{findFirst:vi.fn().mockResolvedValue(null)} };
  const svc=createCodingService(db as unknown as Parameters<typeof createCodingService>[0]);
  const first=await svc.registerRecord('tenant','QUOTE','id','user','Q123');
  expect(first).toMatchObject({code:'QUOTE-000001',sourceCode:'Q123',allocatedBy:'user'});
  await svc.registerRecord('tenant','QUOTE','id','user','Q999');
  expect(create).toHaveBeenCalledTimes(1);
  expect(findFirst).toHaveBeenCalledWith({where:{tenantId:'tenant',entityType:'QUOTE',registrationKey:'id'}});
});

it('adopts a previously allocated account number without consuming a second sequence',async()=>{
  const db={codingAllocationLog:{findFirst:vi.fn().mockResolvedValue(null),create:vi.fn(async ({data})=>data)}};
  const svc=createCodingService(db as unknown as Parameters<typeof createCodingService>[0]);
  expect((await svc.registerRecord('t','ACCOUNT','id','user','ACC-3')).code).toBe('ACC-3');
});
