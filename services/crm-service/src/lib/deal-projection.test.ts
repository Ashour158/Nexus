import {it,expect,vi} from 'vitest';
import {removeDealProjectionCopies} from './deal-projection.js';
import {getFieldHistory} from './field-history.js';
import {scoreAccountPair} from '../services/dedup.service.js';

it('filters old history for the current role, even after policy changes and direct field requests',async()=>{
  const policy = vi.fn().mockResolvedValue([]);
  const history = vi.fn(async ({where}) => where.fieldName?.notIn?.includes('amount') ? [] : [{fieldName:'amount',newValue:'476123'}]);
  const db = {fieldPermission:{findMany:policy},fieldChangeLog:{findMany:history}} as never;
  const read = (field?:string) => getFieldHistory(db,'tenant','deal','deal1',field,['SALES_REP']);
  expect(await read()).toHaveLength(1);
  policy.mockResolvedValue([{field:'amount',canRead:false}]);
  expect(await read()).toEqual([]);
  expect(await read('amount')).toEqual([]);
  expect(await getFieldHistory(db,'tenant','deal','deal1','amount',['ADMIN'])).toHaveLength(1);
  expect(policy).toHaveBeenLastCalledWith(expect.objectContaining({where:{tenantId:'tenant',module:'deal',roleName:{in:['SALES_REP']},deletedAt:null}}));
});

it('suppresses legacy projections in activities, flattened timelines, notes and previews',()=>{
  const description = 'Amount: 476123 USD | Pipeline: P | Stage: S';
  const response={data:[{description},{content:description},{snippet:description},{description:'Amount: 476123 USD',customFields:{sourceEventType:'deal.created'}},{description:'Call purchasing'}]};
  removeDealProjectionCopies(response);
  expect(JSON.stringify(response)).not.toContain('476123');
  expect(JSON.stringify(response)).toContain('Call purchasing');
});

it('matches normalized contacts independently of account name or business type',()=>{
  expect(scoreAccountPair({name:'Arab Labs',email:' Inbox@Example.test '},{name:'Noor',email:'inbox@example.test'})).toBe(1);
  expect(scoreAccountPair({name:'Ahmad',phone:'+201001234567'},{name:'Ahmed',phone:'0100 123 4567',country:'EG'})).toBe(1);
  expect(scoreAccountPair({name:'A'},{name:'B'})).toBe(0);
});

it('never falls back to unrestricted deal history when policy reads fail',async()=>{
  const query = vi.fn();
  const db={fieldPermission:{findMany:vi.fn().mockRejectedValue(new Error('offline'))},fieldChangeLog:{findMany:query}};
  await expect(getFieldHistory(db as never,'tenant','deal','d',undefined,['SALES_REP'])).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
});
