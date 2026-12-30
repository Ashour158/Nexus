import {afterEach,expect,it,vi} from 'vitest';
import {forwardCurrency} from './forward';
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
it('forwards a three-decimal currency once and preserves conflict status',async()=>{
  vi.stubEnv('FINANCE_SERVICE_URL','http://finance.test/api/v1/');
  const body={code:'KWD',decimalPlaces:3};
  const send=vi.fn().mockResolvedValueOnce(Response.json({success:true,data:body},{status:201})).mockResolvedValueOnce(Response.json({success:false},{status:409}));
  vi.stubGlobal('fetch',send);
  expect((await forwardCurrency('Bearer fixture','POST',body)).status).toBe(201);
  expect(send).toHaveBeenCalledWith('http://finance.test/api/v1/currencies',expect.objectContaining({method:'POST',body:JSON.stringify(body),
    headers:expect.objectContaining({Authorization:'Bearer fixture'}),cache:'no-store'}));
  expect((await forwardCurrency('Bearer fixture','PATCH',{isBase:true},'curr')).status).toBe(409);
  expect(send).toHaveBeenCalledTimes(2);
});
it('rejects invalid requests and does not repeat an ambiguous write',async()=>{
  const send=vi.fn().mockRejectedValue(new Error('unreachable'));
  vi.stubGlobal('fetch',send);
  expect((await forwardCurrency(null,'POST',{})).status).toBe(401);
  expect((await forwardCurrency('Bearer fixture','DELETE',undefined,'..')).status).toBe(400);
  expect((await forwardCurrency('Bearer fixture','POST',{})).status).toBe(503);
  expect(send).toHaveBeenCalledTimes(1);
});
