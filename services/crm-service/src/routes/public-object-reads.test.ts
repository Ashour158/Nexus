import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerPublicObjectReads } from './public-object-reads.js';

it('omits denied fields and opted-out channels for list and record tokens',async () => {
  const api=Fastify();
  const secret='private-loopback-only';
  vi.stubEnv('INTERNAL_SERVICE_TOKEN',secret);
  try {
    const rows=[{id:'a',email:'hidden@example.org',phone:'opted-out',mobile:'opted-out',jobTitle:'hidden',
      doNotEmail:true,doNotCall:true}];
    await registerPublicObjectReads(api,{
      contact:{findMany:vi.fn(async()=>rows)},
      fieldPermission:{findMany:vi.fn(async()=>[{field:'jobTitle'}])},
    } as never);
    for (const suffix of ['', '/a']) {
      const result=await api.inject({url:'/api/v1/internal/public/objects/contacts'+suffix,
        headers:{'x-service-token':secret,'x-tenant-id':'t'}});
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toMatch(/hidden|opted-out/);
      expect(result.body).toContain('doNotEmail');
    }
  } finally {
    vi.unstubAllEnvs();
    await api.close();
  }
});
