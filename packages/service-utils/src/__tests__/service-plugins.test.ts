import { afterEach, expect, it, vi } from 'vitest';
import { getTenantId } from '../request-context.js';
import { createService } from '../server.js';

afterEach(() => vi.unstubAllEnvs());

it('boots the optional documentation and upload plugins with the authenticated service stack', async () => {
  vi.stubEnv('ENABLE_SWAGGER', 'true');
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('AUTH_JWKS_URL', '');
  vi.stubEnv('AUDIT_TRAIL', 'off');
  const origin = 'https://app.example.test';
  const app = await createService({
    name: 'plugin-check', port: 0, jwtSecret: 'secret-for-the-local-test-only'.repeat(2),
    corsOrigins: [origin], enableMultipart: true,
  });
  const url = '/api/v1/contacts/import';
  try {
    app.post(url, async request => {
      const file = await request.file();
      return { tenant: getTenantId(), file: file?.filename, size: (await file?.toBuffer())?.length, language: request.cookies.language };
    });
    const spec = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(spec.statusCode).toBe(200);
    expect(spec.json().paths[url].post).toBeDefined();
    const docs = await app.inject({ method: 'GET', url: '/docs/' });
    expect(docs.statusCode).toBe(200);
    expect(docs.headers['content-type']).toMatch(/^text\/html/);

    const upload = {
      method: 'POST' as const, url,
      headers: { origin, 'content-type': 'multipart/form-data; boundary=Upload', cookie: 'language=en' },
      payload: [
        '--Upload', 'Content-Disposition: form-data; name="file"; filename="contacts.csv"',
        'Content-Type: text/csv', '', 'name', '--Upload--', '',
      ].join('\r\n'),
    };
    expect((await app.inject(upload)).statusCode).toBe(401);
    const token = app.jwt.sign({ sub: 'user', tenantId: 'tenant', roles: ['ADMIN'], permissions: ['*'] });
    const response = await app.inject({ ...upload, headers: { ...upload.headers, authorization: 'Bearer ' + token } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ tenant: 'tenant', file: 'contacts.csv', size: 4, language: 'en' });
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  } finally {
    await app.close();
  }
}, 30_000);
