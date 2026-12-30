import { expect, it, vi } from 'vitest';
import { runReportQuery } from './reports.query.js';
import type { CrmPrisma } from '../prisma.js';

const audience = [{sub:'rep',roles:['SALES_REP'],permissions:['deals:read:own']}];
function fixture(rows: Record<string, unknown>[]) {
  const findMany=vi.fn(async()=>rows);
  const prisma={deal:{findMany},fieldPermission:{findMany:async()=>[{field:'name',canRead:false}]}} as unknown as CrmPrisma;
  return {prisma,findMany};
}

it('counts over the full visible dataset before paging and does not combine monetary units',async()=>{
  const {prisma,findMany}=fixture([
    ...Array.from({length:501},()=>({status:'WON',amount:'0.1',currency:'EGP'})),
    {status:'OPEN',amount:1,currency:'USD'},{status:'OPEN',amount:2,currency:'EGP'},
  ]);
  const spec={entity:'deal' as const,groupBy:'status',sortBy:'count',sortDir:'desc' as const,columns:['status','count','sum(amount)'],limit:1};
  expect(await runReportQuery(prisma,'org',spec,audience)).toMatchObject({total:2, rows:[{status:'WON',count:501,'sum(amount)':50.1}]});
  expect(await runReportQuery(prisma,'org',{...spec,offset:1},audience)).toMatchObject({rows:[{status:'OPEN',count:2,'sum(amount)':null}]});
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:'org',deletedAt:null,ownerId:{in:['rep']}}}));
});
it('applies masking before filters and excludes internal columns even when selected explicitly',async()=>{
  const {prisma}=fixture([{name:'Restricted',tenantId:'org',customFields:{a:1},phoneHash:'test',createdAt:new Date('2026-02-02Z')}]);
  const spec={entity:'deal' as const,columns:['name','tenantId','customFields','phoneHash']};
  expect((await runReportQuery(prisma,'org',{...spec,filters:[{field:'createdAt',operator:'contains',value:'2026-02'}]},audience)).rows)
    .toEqual([{name:null,tenantId:null,customFields:null,phoneHash:null}]);
  expect((await runReportQuery(prisma,'org',{...spec,filters:[{field:'name',operator:'contains',value:'Rest'}]},audience)).total).toBe(0);
});
