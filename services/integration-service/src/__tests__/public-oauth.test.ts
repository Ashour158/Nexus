import Fastify from 'fastify';
import requestContext from '@fastify/request-context';
import { describe, expect, it, vi } from 'vitest';
import { hashToken } from '../api-tokens/token.js';
import { createInMemoryApiTokenStore } from '../api-tokens/store.js';
import { requireApiToken, usesTokenLimit } from '../api-tokens/plugin.js';
import { slidingWindow } from '../api-tokens/rate-limit.js';
import { registerPublicOAuth } from '../api-tokens/oauth.routes.js';
import { challenge, registration } from '../api-tokens/oauth.js';

const clientId = 'clj8273000000t7s4w19jlpip';
const tenantId = 'tenant-a';
const endpoint = '/api/v1/ext/v1/oauth/token';
const auth = '/api/v1/integrations/oauth/authorize';
const clients = '/api/v1/integrations/oauth/clients';
const redirect = 'https://example.test/cb';
const verifier = 'a'.repeat(48);
const fields = {
  response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 'opaque state', scope: 'reports:read',
  code_challenge_method: 'S256', code_challenge: challenge(verifier),
};
const metadata = { name: 'BI', scopes: ['reports:read'], redirect_uris: [redirect], grant_types: ['client_credentials','authorization_code'] };

async function fixture() {
  let client: Record<string, unknown>;
  let code: Record<string, unknown> | undefined;
  const tokens: Record<string, unknown>[] = [];
  const transaction: Record<string, unknown> = {
    $queryRaw: vi.fn(),
    publicOAuthClient: {
      create: ({ data }: { data: object }) => (client = { ...data, id: clientId }),
      findFirst: ({ where }: { where: { id: string; secretHash?: string } }) =>
        where.id === clientId && (!where.secretHash || where.secretHash === client.secretHash) ? client : null,
    },
    publicAuthorizationCode: {
      create: ({ data }: { data: object }) => (code = { ...data, id: 'code-id' }),
      findFirst: ({ where }: { where: { codeHash: string } }) => code?.codeHash === where.codeHash ? code : null,
      updateMany: () => { code!.usedAt = new Date(); return { count: 1 }; },
    },
    apiToken: {
      create: ({ data }: { data: Record<string, unknown> }) => tokens.push(data),
      updateMany: vi.fn(),
    },
  };
  transaction.$transaction = (callback: (tx: object) => unknown) => callback(transaction);
  const app = Fastify();
  app.decorateRequest('user', null, []);
  app.addHook('preHandler', async request => {
    (request as unknown as { user: object }).user = {
      sub: 'owner', tenantId, permissions: request.headers['x-low'] ? [] : ['integrations:*'],
    };
  });
  await registerPublicOAuth(app, transaction as never, transaction as never);
  const result = await app.inject({ url: clients, method: 'POST', payload: metadata });
  expect(result.statusCode).toBe(201);
  const secret = result.json().client_secret;
  expect(client!.secretHash).toBe(hashToken(secret));
  const issue = (payload: string) => app.inject({
    url: endpoint, method: 'POST',
    headers: { authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
    payload,
  });
  return { app, issue, tokens };
}

describe('OAuth confidential-client grants', () => {
  it('keeps the grant and redirect allowlists narrow', () => {
    expect(registration.safeParse({ ...metadata, scopes: ['*'] }).success).toBe(false);
    for (const uri of ['http://example.test', 'https://example.test/#state', 'https://u:p@example.test', 'https://example.test?code=x']) {
      expect(registration.safeParse({ ...metadata, redirect_uris: [uri] }).success).toBe(false);
    }
  });
  it('requires client authentication, disallows grant escalation, returns hash-only access tokens', async () => {
    const { app, issue, tokens } = await fixture();
    expect((await app.inject({ url: clients, method: 'POST', headers: { 'x-low': 'true' }, payload: metadata })).statusCode).toBe(403);
    expect((await app.inject({ url: endpoint, method: 'POST', payload: { grant_type: 'client_credentials' } })).statusCode).toBe(401);
    expect((await issue('grant_type=password')).json()).toEqual({ error: 'unsupported_grant_type' });
    expect((await issue('grant_type=client_credentials&scope=*&scope=reports:read')).statusCode).toBe(400);
    expect((await issue('grant_type=client_credentials&scope=crm:accounts:read')).json()).toEqual({ error: 'invalid_scope' });
    const result = await issue('grant_type=client_credentials&scope=reports%3Aread');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json()).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'reports:read' });
    expect(tokens).toEqual([expect.objectContaining({ tenantId, tokenHash: hashToken(result.json().access_token), oauthClientId: clientId })]);
    expect(JSON.stringify(tokens)).not.toContain(result.json().access_token);
    await app.close();
  });
  it('previews, denies or grants explicit consent, binding redirect and PKCE to one use', async () => {
    const { app, issue, tokens } = await fixture();
    const preview = await app.inject({ method: 'GET', url: auth, query: fields });
    expect(preview.json()).toMatchObject({ name: 'BI', scopes: ['reports:read'] });
    const consent = (approve: boolean, uri = redirect) => app.inject({ method: 'POST', url: auth, payload: { ...fields, approve, redirect_uri: uri } });
    expect((await consent(true, redirect + '/other')).statusCode).toBe(400);
    const denied = await consent(false);
    expect(new URL(denied.headers.location!).searchParams.get('error')).toBe('access_denied');
    const accepted = await consent(true);
    expect(accepted.statusCode).toBe(303);
    const params = new URL(accepted.headers.location!).searchParams;
    expect(params.get('state')).toBe(fields.state);
    const redeem = (proof: string) => issue(new URLSearchParams({
      grant_type: 'authorization_code', code: params.get('code')!, redirect_uri: redirect, code_verifier: proof,
    }).toString());
    expect((await redeem('b'.repeat(48))).json()).toEqual({ error: 'invalid_grant' });
    expect((await redeem(verifier)).statusCode).toBe(200);
    expect((await redeem(verifier)).json()).toEqual({ error: 'invalid_grant' });
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ createdBy: 'owner', oauthCodeId: 'code-id' });
    await app.close();
  });
});

it('enforces independent Redis token quotas on one IP, charges denied scopes and fails closed', async () => {
  const app = Fastify();
  await app.register(requestContext);
  const store = createInMemoryApiTokenStore();
  const create = (scope: string) => store.create({ name: 'x', tenantId, scopes: [scope] });
  const one = await create('reports:read');
  const two = await create('reports:read');
  const denied = await create('webhooks:read');
  const used = new Set<string>();
  const run = vi.fn(async (_script: string, _count: number, key: string) => {
    const allowed = !used.has(key);
    used.add(key);
    return [Number(allowed), 0, 38];
  });
  const limiter = slidingWindow({ eval: run } as never, 1);
  const handles = usesTokenLimit(store);
  const bypass: boolean[] = [];
  app.addHook('onRequest', async req => { bypass.push(await handles(req)); });
  app.get('/api/v1/ext/v1/reports', { preHandler: requireApiToken(['reports:read'], { store, limiter }) }, async () => ({ ok: true }));
  const get = (token: string) => app.inject({ url: '/api/v1/ext/v1/reports', headers: { authorization: 'Bearer ' + token } });
  expect((await get('invalid')).statusCode).toBe(401);
  expect((await get(one.token)).statusCode).toBe(200);
  const blocked = await get(one.token);
  expect(blocked.statusCode).toBe(429);
  expect(blocked.headers['retry-after']).toBe('38');
  expect((await get(two.token)).statusCode).toBe(200);
  expect((await get(denied.token)).statusCode).toBe(403);
  expect((await get(denied.token)).statusCode).toBe(429);
  expect([...used]).toEqual([one, two, denied].map(t => 'nx:public:v1:limit:' + t.record.id));
  expect(bypass).toEqual([false,true,true,true,true,true]);
  run.mockRejectedValueOnce(new Error('redis unavailable'));
  expect((await get(two.token)).statusCode).toBe(503);
  await app.close();
});
