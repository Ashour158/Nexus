import {afterEach,expect,it,vi} from 'vitest';
import {NextRequest} from 'next/server';
import {scheduleRequest} from './schedule-api';
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
it('requires a session, a valid route ID and a complete report link',async()=>{
 const send=vi.fn();
 vi.stubGlobal('fetch',send);
 const req=new NextRequest('https://app.test/',{headers:{authorization:'Bearer signed'}});
 expect((await scheduleRequest(new NextRequest('https://app.test/'),'abc','list')).status).toBe(401);
 expect((await scheduleRequest(req,'..','remove')).status).toBe(400);
 expect((await scheduleRequest(req,'abc','download')).status).toBe(400);
 expect(send).not.toHaveBeenCalled();
});
it('forwards only a signed identity and the selected schedule download parameters',async()=>{
 vi.stubEnv('REPORTING_SERVICE_URL','http://reports.test/api/v1/');
 const send=vi.fn().mockResolvedValue(new Response('Report',{headers:{'Content-Type':'text/csv','Content-Disposition':'attachment'}}));
 vi.stubGlobal('fetch',send);
 const req=new NextRequest('https://app.test/?tenantId=other&format=csv&model=saved&run=2026-12-14T07:00:00Z',
   {headers:{authorization:'Bearer signed','x-tenant-id':'other'}});
 const result=await scheduleRequest(req,'schedule','download');
 expect(result.status).toBe(200);
 expect(await result.text()).toBe('Report');
 expect(send.mock.calls[0][0]).toBe('http://reports.test/api/v1/saved-reports/deliveries/schedule?format=csv&model=saved&run=2026-12-14T07%3A00%3A00Z');
 expect(send.mock.calls[0][1].headers).toEqual({authorization:'Bearer signed'});
 expect(result.headers.get('cache-control')).toContain('no-store');
});
