import {afterEach,expect,it,vi} from 'vitest';
import {executeReport,type ReportQuery} from './report-engine.js';
import type {ReportingPrisma} from '../prisma.js';

afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
const query:ReportQuery={objectType:'deals',columns:['value','closeDate'],filters:[]};
const run=()=>executeReport({} as ReportingPrisma,'org',query,{authorization:'Bearer rep'});
it('resolves aliases against the authenticated CRM source and preserves totals',async()=>{
  vi.stubEnv('CRM_SERVICE_URL','http://crm.test/api/v1/');
  const send=vi.fn().mockResolvedValue(Response.json({data:{rows:[{amount:50,expectedCloseDate:'2027-01-01',other:99}],total:9}}));
  vi.stubGlobal('fetch',send);
  expect(await run()).toEqual({rows:[{value:50,closeDate:'2027-01-01'}],total:9});
  expect(send.mock.calls[0][0]).toBe('http://crm.test/api/v1/reports/query');
  expect(send.mock.calls[0][1].headers.Authorization).toBe('Bearer rep');
});
it('never converts incomplete data or denied source reads to empty success',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({success:false})).mockResolvedValueOnce(new Response(null,{status:403})));
  await expect(run()).rejects.toMatchObject({statusCode:503});
  await expect(run()).rejects.toMatchObject({statusCode:403});
});
