import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerPublicApiRoutes } from '../routes/public-api.routes.js';
import { createInMemoryApiTokenStore, type ApiTokenStore } from '../api-tokens/store.js';
import { createIdempotencyStore } from '../lib/idempotency.js';
import type { FinanceGateway } from '../services/finance-gateway.js';

/**
 * Rotation, revocation and last-used, proven on the surface that matters.
 *
 * The token is the only credential an integration has. These tests drive the
 * external API with a real token, rotate it, and check that the old secret stops
 * working when it should, that the replacement works immediately, and that a
 * revoked token is refused with a reason an integrator can act on.
 */

const TENANT = 'tenant_1';

function fakeGateway(): FinanceGateway {
  const ok = vi.fn(async () => ({ data: [] }));
  return {
    listQuotes: ok,
    getQuote: vi.fn(async () => null),
    createQuote: vi.fn(async () => ({ id: 'q1' })),
    listInvoices: ok,
    getInvoice: vi.fn(async () => null),
    createInvoice: vi.fn(async () => ({ id: 'inv1' })),
    listProducts: ok,
  } as unknown as FinanceGateway;
}

interface Harness {
  app: FastifyInstance;
  store: ApiTokenStore;
  token: string;
  tokenId: string;
  setNow: (date: Date) => void;
}

async function harness(): Promise<Harness> {
  const app = Fastify();
  const store = createInMemoryApiTokenStore();
  const { record, token } = await store.create({
    tenantId: TENANT,
    name: 'ERP sync',
    scopes: ['quotes:read'],
    createdBy: 'user_1',
  });
  let current = new Date('2026-12-10T10:00:00Z');
  await registerPublicApiRoutes(app, {
    auth: { store, now: () => current },
    finance: fakeGateway(),
    webhooks: { listSubscriptions: vi.fn(), listDeliveries: vi.fn(), replayDelivery: vi.fn() } as never,
    idempotency: createIdempotencyStore(),
    now: () => current,
  });
  await app.ready();
  return { app, store, token, tokenId: record.id, setNow: (d) => { current = d; } };
}

const auth = (token: string) => ({ authorization: 'Bearer ' + token });

describe('rotating a token', () => {
  it('issues a working replacement and retires the old secret when the grace window is zero', async () => {
    const { app, store, token, tokenId, setNow } = await harness();

    const before = await app.inject({ method: 'GET', url: '/ext/whoami', headers: auth(token) });
    expect(before.statusCode).toBe(200);

    const rotated = await store.rotate(TENANT, tokenId, { graceSeconds: 0, now: () => new Date('2026-12-10T10:05:00Z') });
    expect(rotated).not.toBeNull();
    expect(rotated!.token).not.toBe(token);
    expect(rotated!.previous.rotatedAt).toBeInstanceOf(Date);

    setNow(new Date('2026-12-10T10:06:00Z'));
    const oldToken = await app.inject({ method: 'GET', url: '/ext/whoami', headers: auth(token) });
    expect(oldToken.statusCode).toBe(401);

    const newToken = await app.inject({
      method: 'GET',
      url: '/ext/whoami',
      headers: auth(rotated!.token),
    });
    expect(newToken.statusCode).toBe(200);
    expect(newToken.json().data.scopes).toEqual(['quotes:read']);
    await app.close();
  });

  it('keeps the old secret working through the grace window, then stops it', async () => {
    const { app, store, token, tokenId, setNow } = await harness();
    const rotated = await store.rotate(TENANT, tokenId, {
      graceSeconds: 3600,
      now: () => new Date('2026-12-10T10:00:00Z'),
    });

    setNow(new Date('2026-12-10T10:30:00Z'));
    const duringGrace = await app.inject({ method: 'GET', url: '/ext/whoami', headers: auth(token) });
    expect(duringGrace.statusCode).toBe(200);

    setNow(new Date('2026-12-10T11:30:01Z'));
    const afterGrace = await app.inject({ method: 'GET', url: '/ext/whoami', headers: auth(token) });
    expect(afterGrace.statusCode).toBe(401);

    const replacement = await app.inject({
      method: 'GET',
      url: '/ext/whoami',
      headers: auth(rotated!.token),
    });
    expect(replacement.statusCode).toBe(200);
    await app.close();
  });

  it('will not rotate a token that was already revoked', async () => {
    const { store, tokenId } = await harness();
    await store.revoke(TENANT, tokenId);
    expect(await store.rotate(TENANT, tokenId)).toBeNull();
  });

  it('will not rotate another tenant\'s token', async () => {
    const { store, tokenId } = await harness();
    expect(await store.rotate('someone_else', tokenId)).toBeNull();
  });
});

describe('revocation and last-used', () => {
  it('refuses a revoked token and says so', async () => {
    const { app, store, token, tokenId } = await harness();
    await store.revoke(TENANT, tokenId);

    const res = await app.inject({ method: 'GET', url: '/ext/quotes', headers: auth(token) });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('TOKEN_REVOKED');
    await app.close();
  });

  it('records the last time a token was used, and shows it in the list', async () => {
    const { app, store, token } = await harness();
    await app.inject({ method: 'GET', url: '/ext/whoami', headers: auth(token) });

    const rows = await store.list(TENANT);
    expect(rows).toHaveLength(1);
    expect(rows[0].lastUsedAt).toBeInstanceOf(Date);
    expect(rows[0].tokenPrefix).toHaveLength(12);
    // The plaintext is never in a listed record.
    expect(JSON.stringify(rows[0])).not.toContain(token);
    await app.close();
  });
});

describe('the published version table', () => {
  it('is reachable with a token and states the current version', async () => {
    const { app, token } = await harness();
    const res = await app.inject({ method: 'GET', url: '/ext/meta/versions', headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.current).toBe('v1');
    expect(res.json().data.rules.unknown).toContain('UNSUPPORTED_API_VERSION');
    await app.close();
  });
});
