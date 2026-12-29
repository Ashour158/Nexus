import {afterEach,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {POST} from './route';
import {GET} from './[id]/export/route';
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
const headers={authorization:'Bearer valid','x-tenant-id':'wrong'};
it('normalizes API roots and leaves tenant selection with the authenticated service',async()=>{
  vi.stubEnv('REPORTING_SERVICE_URL','http://reporting.test/api/v1/');
  const send=vi.fn().mockResolvedValueOnce(Response.json({data:{id:'abc'}},{status:201}))
    .mockResolvedValueOnce(new Response('Status,Count',{headers:{'content-type':'text/csv'}}));
  vi.stubGlobal('fetch',send);
  const save=await POST(new NextRequest('https://web.test/',{headers,method:'POST',body:'{}'}));
  expect(save.status).toBe(201);
  expect(send.mock.calls[0][0]).toBe('http://reporting.test/api/v1/saved-reports');
  expect(send.mock.calls[0][1].headers).toEqual({authorization:headers.authorization,'Content-Type':'application/json'});
  const out=await GET(new NextRequest('https://web.test/?format=csv&tenantId=other',{headers}),{params:Promise.resolve({id:'abc'})});
  expect(await out.text()).toBe('Status,Count');
  expect(send.mock.calls[1][0]).toBe('http://reporting.test/api/v1/saved-reports/abc/export?format=csv');
  expect(out.headers.get('cache-control')).toContain('no-store');
});
it('rejects anonymous requests, invalid identifiers and failed responses masquerading as spreadsheets',async()=>{
  const send=vi.fn().mockResolvedValue(Response.json({success:false}));
  vi.stubGlobal('fetch',send);
  expect((await POST(new NextRequest('https://web.test/'))).status).toBe(401);
  const req=new NextRequest('https://web.test/?format=xlsx',{headers});
  expect((await GET(req,{params:Promise.resolve({id:'..'})})).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
  expect((await GET(req,{params:Promise.resolve({id:'abc'})})).status).toBe(502);
});
