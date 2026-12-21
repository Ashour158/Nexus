import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryApiTokenStore } from '../api-tokens/store.js';
import { PUBLIC_SCOPES } from '../api-tokens/scopes.js';
import { registerPublicApiRoutes } from '../routes/public-api.routes.js';
import { publicObjectRequest, type ObjectRequest } from '../services/public-objects.js';

const base = '/api/v1/ext/v1/';
const resources = ['accounts', 'contacts', 'leads', 'deals', 'activities', 'notes', 'tickets',
  'products', 'quotes', 'orders', 'invoices', 'payments', 'custom-objects/shipments', 'reports'];

beforeEach(() => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-service-token');
  vi.stubEnv('INTEGRATION_ENCRYPTION_KEY', 'x'.repeat(32));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function harness(scopes: string[] = [...PUBLIC_SCOPES], budget = 1000) {
  const app = Fastify();
  const store = createInMemoryApiTokenStore();
  const token = async (tenantId: string) => {
    const { token } = await store.create({ tenantId, name: 'ERP', scopes });
    return { authorization: 'Bearer ' + token };
  };
  const headers = await token('tenant-one');
  const objects = vi.fn(async (args: ObjectRequest) => args.action
    ? { id: args.id, status: args.action === 'send' ? 'SENT' : 'COMPLETED' }
    : args.id ? { id: args.id } : args.afterId ? [{ id: 'b' }] : [{ id: 'a' }, { id: 'b' }]);
  const cache = new Map<string, string>();
  const redis = {
    get: (key: string) => cache.get(key),
    set: (key: string, value: string, _ex: string, _ttl: number, nx?: string) => {
      if (nx && cache.has(key)) return null;
      cache.set(key, value);
      return 'OK';
    },
    eval: vi.fn(),
  };
  const webhooks = { replayDelivery: vi.fn(async () => true), createSubscription: vi.fn(async () => ({ signingSecret: 'private-secret' })) };
  await registerPublicApiRoutes(app, { auth: { store, limiter: async () => ({ limit:budget, remaining:Math.max(0,budget-1), resetSeconds:60, allowed:budget-- > 0 }) }, finance: {} as never, objects,
    webhooks: webhooks as never, redis: redis as never });
  return { app, token, headers, objects, webhooks, cache };
}

describe('public v1 HTTP contract', () => {
  it('publishes scoped capability discovery and returns 429 with a retry delay at quota', async () => {
    const {app,headers} = await harness(['crm:contacts:read'],1);
    const catalog = (await app.inject({url:base+'capabilities',headers})).json().data;
    expect(catalog.version).toBe('v1');
    expect(catalog.operations).toContainEqual({method:'GET',path:'contacts',scope:'crm:contacts:read',enabled:true,idempotencyKey:false});
    expect(catalog.operations.some((op: {method:string; enabled:boolean}) => op.method==='POST' && op.enabled)).toBe(false);
    const exhausted = await app.inject({url:base+'contacts',headers});
    expect(exhausted.statusCode).toBe(429);
    expect(exhausted.headers['retry-after']).toBe('60');
    await app.close();
  });
  it('replays only the specified subscription delivery once per key', async () => {
    const {app,headers,webhooks} = await harness(['webhooks:write']);
    const request = () => app.inject({url:base+'webhooks/sub/deliveries/row/replay',method:'POST',
      headers:{...headers,'idempotency-key':'retry-one-0001'},payload:{}});
    expect((await request()).statusCode).toBe(202);
    expect((await request()).statusCode).toBe(202);
    expect(webhooks.replayDelivery).toHaveBeenCalledWith('row','sub');
    expect(webhooks.replayDelivery).toHaveBeenCalledTimes(1);
    await app.close();
  });
  it.each(resources)('lists %s, follows a signed keyset cursor, and reads one record', async resource => {
    const { app, token, headers, objects } = await harness();
    const first = await app.inject({ url: base + resource + '?limit=1', headers: { ...headers, 'x-tenant-id': 'spoof' } });
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual([{ id: 'a' }]);
    expect(objects.mock.calls[0]![0]).toMatchObject({ principal: { tenantId: 'tenant-one' }, limit: 2 });
    const url = base + resource + '?cursor=' + first.json().nextCursor;
    expect((await app.inject({ url, headers })).json()).toEqual({ success: true, data: [{ id: 'b' }], nextCursor: null });
    expect(objects.mock.calls[1]![0].afterId).toBe('a');
    expect((await app.inject({ url, headers: await token('tenant-two') })).statusCode).toBe(422);
    expect((await app.inject({ url: base + resource + '/b', headers })).json().data.id).toBe('b');
    expect(objects).toHaveBeenCalledTimes(3);
    await app.close();
  });

  it('rejects missing credentials, unrelated scopes, forged cursors, oversized pages and path traversal', async () => {
    const { app, headers, objects } = await harness(['crm:contacts:read', 'crm:custom-objects:read']);
    expect((await app.inject({ url: base + 'contacts' })).statusCode).toBe(401);
    expect((await app.inject({ url: base + 'deals', headers })).statusCode).toBe(403);
    for (const part of ['contacts?cursor=oops', 'contacts?limit=201', 'custom-objects/bad%2Ftable']) {
      expect((await app.inject({ url: base + part, headers })).statusCode).toBe(422);
    }
    expect(objects).not.toHaveBeenCalled();
    await app.close();
  });

  it.each([
    ['quotes/q/send', { approvalRequestId: 'approval' }, 'SENT'],
    ['invoices/i/capture', { approvalRequestId: 'approval', amount: '12.34', method: 'WIRE', currency: 'SAR', reference: 'txn' }, 'COMPLETED'],
  ] as const)('executes %s exactly once across duplicate requests', async (route, payload, status) => {
    const { app, headers, objects } = await harness();
    const req = { url: base + route, method: 'POST' as const, payload };
    expect((await app.inject({ ...req, headers })).statusCode).toBe(422);
    const keyed = { ...headers, 'idempotency-key': 'retry-1' };
    for (let n = 0; n < 2; n++) expect((await app.inject({ ...req, headers: keyed })).json().data.status).toBe(status);
    expect((await app.inject({ ...req, headers: keyed, payload: { ...payload, approvalRequestId: 'changed' } })).statusCode).toBe(409);
    expect(objects).toHaveBeenCalledTimes(1);
    expect(objects.mock.calls[0]![0]).toMatchObject({ key: 'retry-1', body: payload });
    await app.close();
  });

  it('allows only registered webhook events and keeps the signing secret encrypted on replay', async () => {
    const { app, headers, webhooks, cache } = await harness();
    const req = { method: 'POST' as const, url: base + 'webhooks', headers: { ...headers, 'idempotency-key': 'hook' } };
    const payload = { name: 'Pipeline', targetUrl: 'https://example.org/events', events: ['made.up'] };
    expect((await app.inject({ ...req, payload })).statusCode).toBe(422);
    payload.events = ['deal.won'];
    for (let n = 0; n < 2; n++) expect((await app.inject({ ...req, payload })).json().data.signingSecret).toBe('private-secret');
    expect(webhooks.createSubscription).toHaveBeenCalledTimes(1);
    expect([...cache.values()].join('')).not.toContain('private-secret');
    await app.close();
  });

  it('passes the authenticated tenant to the right internal service and never converts upstream failures to success', async () => {
    const mock = vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: [] }))
      .mockResolvedValueOnce(Response.json({ success: false }, { status: 503 }));
    vi.stubGlobal('fetch', mock);
    const args: ObjectRequest = {
      principal: { kind: 'API_TOKEN', tokenId: 'token', tenantId: 'tenant', name: 'ERP', scopes: [] },
      resource: 'custom-objects', apiName: 'shipments', afterId: 'previous', limit: 3,
    };
    expect(await publicObjectRequest(args)).toEqual([]);
    expect(String(mock.mock.calls[0]![0])).toContain('/api/v1/internal/public/objects/custom-objects/shipments?limit=3&afterId=previous');
    expect(mock.mock.calls[0]![1].headers['x-tenant-id']).toBe('tenant');
    await expect(publicObjectRequest(args)).rejects.toMatchObject({ statusCode: 503 });
  });
});
