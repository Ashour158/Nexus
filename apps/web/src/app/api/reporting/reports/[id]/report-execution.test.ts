import {afterEach,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {GET} from './route';
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
function read(query='',auth=true) {
  return GET(new NextRequest('https://example.test/reports/one'+query,{headers:auth?{authorization:'Bearer test'}:{}}),{params:Promise.resolve({id:'one'})});
}
it('runs the selected page and joins its definition without trusting tenant input',async()=>{
  vi.stubEnv('REPORTING_SERVICE_URL','http://reports.test/api/v1/');
  const send=vi.fn().mockResolvedValueOnce(Response.json({data:{id:'one'}}))
    .mockResolvedValueOnce(Response.json({data:{rows:[{value:8}],total:501}}));
  vi.stubGlobal('fetch',send);
  const response=await read('?offset=500&tenantId=other');
  expect((await response.json()).data).toMatchObject({data:[{value:8}],total:501});
  expect(send).toHaveBeenCalledWith('http://reports.test/api/v1/saved-reports/one/run?limit=500&offset=500',
    expect.objectContaining({method:'POST',headers:{authorization:'Bearer test'}}));
});
it('rejects anonymous and unbounded runs before contacting reporting',async()=>{
  const send=vi.fn();vi.stubGlobal('fetch',send);
  expect((await read('',false)).status).toBe(401);
  expect((await read('?limit=99999')).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
});
it('distinguishes a service outage from zero results',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockRejectedValue(new Error('offline')));
  expect((await read()).status).toBe(503);
});
