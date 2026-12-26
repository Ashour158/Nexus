// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';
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
