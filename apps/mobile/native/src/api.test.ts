import { afterEach, expect, it, vi } from 'vitest';
import { sessions, apiOrigin, type Session } from './api';

const ws = { tenantId: 'org1', name: 'Cairo', slug: 'cairo' };
const tokens = (tenantId = 'org1', ttl = 900) => {
  const claims = { sub: 'rep', email: 'rep@example.test', exp: Date.now() / 1000 + ttl, tenantId };
  return { accessToken: 'test.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test', refreshToken: 'opaque-fixture' };
};
function fixture() {
  let value: Session | null = null;
  const vault = { read: async () => value, write: async (session: Session | null) => { value = session; } };
  const client = sessions(vault, () => 'https://nexus.test');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const respond = (data: unknown) => fetch.mockResolvedValueOnce(Response.json({ success: true, data }));
  return { client, fetch, respond, vault };
}
afterEach(() => { vi.unstubAllGlobals(); });
it('binds credentials to a TLS origin and limits cleartext to local development', () => {
  expect(apiOrigin('https://example.test/')).toBe('https://example.test');
  for (const unsafe of ['http://example.test', 'https://u:p@example.test', 'https://example.test/api', 'http://localhost']) {
    expect(() => apiOrigin(unsafe)).toThrow();
  }
  expect(apiOrigin('http://10.0.2.2:3000', true)).toBe('http://10.0.2.2:3000');
});
it('stores only verified MFA sessions and revokes API access on switch', async () => {
  const { client, respond, vault, fetch } = fixture();
  respond({ workspaces: [ws] });
  expect(await client.workspaces('rep@example.test')).toEqual([ws]);
  respond({ mfaRequired: true, mfaToken: 'challenge' });
  expect(await client.login(ws, 'rep@example.test', 'password')).toEqual({ challenge: 'challenge' });
  expect(await vault.read()).toBeNull();
  respond(tokens());
  await client.verify(ws, 'challenge', '123456');
  expect(await vault.read()).toMatchObject({ userId: 'rep', workspace: ws });
  expect(JSON.stringify(await vault.read())).not.toContain('password');
  const old = client.client();
  respond({});
  await client.logout();
  await expect(old.get('/api/v1/accounts')).rejects.toThrow('Workspace changed');
  expect(await vault.read()).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(4);
});
it('rejects credentials from a different workspace', async () => {
  const { client, respond, vault } = fixture();
  respond(tokens('wrong'));
  await expect(client.login(ws, 'rep@example.test', 'password')).rejects.toThrow('workspace');
  expect(await vault.read()).toBeNull();
});
it('rotates once when two requests wake up together and does not replay approval writes', async () => {
  const { client, respond, fetch } = fixture();
  respond(tokens('org1', 25));
  await client.login(ws, 'rep@example.test', 'password');
  respond(tokens());
  await Promise.all([client.access(), client.access()]);
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockResolvedValueOnce(Response.json({ success: false }, { status: 401 }));
  await expect(client.client().post('/api/v1/approval/requests/a/approve', {})).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});
