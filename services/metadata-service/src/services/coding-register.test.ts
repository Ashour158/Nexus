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

it('applies the starting number on new and running scopes without reusing a number',async()=>{
  const rule={id:'r',nextSequence:205,pattern:'{PREFIX}{SEQ:4}',prefix:'Q',separator:'-',sequenceScope:'TENANT',resetPolicy:'NEVER'};
  const seq={upsert:vi.fn().mockResolvedValueOnce({nextValue:3}).mockResolvedValueOnce({nextValue:4}).mockResolvedValueOnce({nextValue:208}),
    updateMany:vi.fn().mockResolvedValueOnce({count:1}).mockResolvedValueOnce({count:0}),
    update:vi.fn().mockResolvedValue({nextValue:207})};
  const db={codingRule:{findFirst:vi.fn().mockResolvedValue(rule)},codingSequence:seq,codingAllocationLog:{findFirst:vi.fn().mockResolvedValue(null)}};
  const svc=createCodingService(db as unknown as Parameters<typeof createCodingService>[0]);
  const issue=()=>svc.allocateCode('t','QUOTE',{tenantId:'t'});
  expect((await issue()).code).toBe('Q-0205');
  expect(seq.upsert.mock.calls[0][0].create.nextValue).toBe(206);
  expect((await issue()).code).toBe('Q-0206');
  expect((await issue()).code).toBe('Q-0207');
  expect(seq.updateMany).toHaveBeenCalledTimes(2);
});

it('reserves a default account reference once and never issues an invoice fallback', async () => {
  const upsert = vi.fn().mockResolvedValue({ nextValue: 8 });
  const db = {
    codingRule: { findFirst: vi.fn().mockResolvedValue(null) },
    codingSequence: { upsert },
    codingAllocationLog: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn(async ({ data }) => data) },
  };
  const service = createCodingService(db as unknown as Parameters<typeof createCodingService>[0]);
  const ctx = { tenantId: 't', ownerId: 'imported-agent' };
  const { code } = await service.allocateCode('t', 'ACCOUNT', ctx);
  expect(code).toBe('ACCOUNT-000007');
  expect(await service.registerRecord('t', 'ACCOUNT', 'buyer', 'actor', code)).toMatchObject({ code });
  await expect(service.allocateCode('t', 'INVOICE', ctx)).rejects.toThrow('NO_CODING_RULE');
  expect(upsert).toHaveBeenCalledTimes(1);
});
