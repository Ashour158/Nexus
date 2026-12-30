// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';
import { PATCH } from './[id]/route';
vi.mock('@/lib/server/dev-preview-data',()=>({DEV_PREVIEW_ENABLED:false}));

it('preserves task idempotency through the web gateway', async()=>{
  const key='5c3f6230-6437-4126-9b84-4cc3fe15c63c';
  const send = vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({success:true},{status:201}));
  try {
    const response=await POST(new NextRequest('http://localhost/api/activities',{method:'POST',
      headers:{authorization:'Bearer test','Idempotency-Key':key},body:JSON.stringify({type:'TASK'})}));
    expect(response.status).toBe(201);
    expect(new Headers(send.mock.calls[0]?.[1]?.headers).get('idempotency-key')).toBe(key);
  } finally {send.mockRestore();}
});

it('forwards visit check-in with the user, tenant and exact version, including stale-write responses', async()=>{
  const send = vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({error:'STALE_ACTIVITY'},{status:412}));
  try {
    const details = {status:'IN_PROGRESS',customFields:{siteVisit:true,visitArrival:'Office'}};
    const response = await PATCH(new NextRequest('http://localhost/api/activities/act1',{method:'PATCH',
      headers:{authorization:'Bearer test','x-tenant-id':'tenant','if-match':'"version"'},body:JSON.stringify(details)}),
      {params:Promise.resolve({id:'act1'})});
    expect(response.status).toBe(412);
    const [target,init]=send.mock.calls[0]!;
    expect(String(target)).toMatch(/\/api\/v1\/activities\/act1$/);
    expect(init?.method).toBe('PATCH');
    expect(init?.body).toBe(JSON.stringify(details));
    const headers = new Headers(init?.headers);
    expect(headers.get('if-match')).toBe('"version"');
    expect(headers.get('authorization')).toBe('Bearer test');
    expect(headers.get('x-tenant-id')).toBe('tenant');
  } finally {send.mockRestore();}
});
