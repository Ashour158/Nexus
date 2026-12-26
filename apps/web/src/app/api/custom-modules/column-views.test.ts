// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DELETE } from './[[...path]]/route';
vi.mock('@/lib/server/dev-preview-data', () => ({ DEV_PREVIEW_ENABLED: false }));
vi.mock('@/lib/server/metadata-mock-store', () => ({}));

it('preserves view version and conflicts without advertising an empty JSON body', async () => {
  const send = vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({success:false},{status:409}));
  try {
    const path=['m','column-views','v'];
    const res = await DELETE(new NextRequest('http://localhost/api/custom-modules/m/column-views/v?version=2',{
      method:'DELETE',headers:{authorization:'Bearer test','x-tenant-id':'workspace'},
    }), {params:Promise.resolve({path})});
    const [url, options] = send.mock.calls[0]!;
    expect(String(url)).toContain('/api/v1/custom-modules/m/column-views/v?version=2');
    const headers = new Headers(options?.headers);
    expect(headers.get('authorization')).toBe('Bearer test');
    expect(headers.has('content-type')).toBe(false);
    expect(res.status).toBe(409);
  } finally {send.mockRestore();}
});
