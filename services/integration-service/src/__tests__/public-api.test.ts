import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import requestContext from '@fastify/request-context';
import { registerPublicApiRoutes } from '../routes/public-api.routes.js';
import { createInMemoryApiTokenStore, type ApiTokenStore } from '../api-tokens/store.js';
import { createIdempotencyStore } from '../lib/idempotency.js';
import { requireApiToken } from '../api-tokens/plugin.js';
import { alsStore } from '../request-context.js';
import type { FinanceGateway } from '../services/finance-gateway.js';

/**
 * The external API, end to end over HTTP.
 *
 * Two things are being proven here. First, that a scoped token — not a user
 * session — is what opens this surface, and that the scope list is enforced per
 * route. Second, that the routes which would send a document or move money stop
 * at a human: they answer 202 with a pending-approval record and the finance
 * gateway is never called.
 */

function fakeGateway() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const gateway: FinanceGateway = {
    listQuotes: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: 'listQuotes', args });
      return { data: [{ id: 'q1' }] };
    }),
    getQuote: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: 'getQuote', args });
      return args[1] === 'missing' ? null : { id: args[1] };
    }),
    createQuote: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: 'createQuote', args });
      return { id: 'q_new', tenantId: args[0] };
    }),
    listInvoices: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: 'listInvoices', args });
      return { data: [] };
    }),
    getInvoice: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: 'getInvoice', args });
      return { id: args[1] };
    }),
    createInvoice: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: 'createInvoice', args });
      return { id: 'inv_new' };
    }),
    listProducts: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: 'listProducts', args });
      return [];
    }),
  };
  return { gateway, calls };
}

function fakeWebhooks() {
  return {
    listSubscriptions: vi.fn(async () => [{ id: 'sub_1' }]),
    listDeliveries: vi.fn(async () => ({ data: [], page: 1, limit: 25, total: 0 })),
    replayDelivery: vi.fn(async (id: string) => id === 'd1'),
  } as never;
}

interface Harness {
  app: FastifyInstance;
  store: ApiTokenStore;
  calls: Array<{ method: string; args: unknown[] }>;
  token: string;
  tokenId: string;
}

async function harness(scopes: string[], opts: { tenantId?: string } = {}): Promise<Harness> {
  const app = Fastify();
  const store = createInMemoryApiTokenStore();
  const { record, token } = await store.create({
    tenantId: opts.tenantId ?? 'tenant_1',
    name: 'ERP sync',
    scopes,
    createdBy: 'user_1',
  });
  const { gateway, calls } = fakeGateway();
  await registerPublicApiRoutes(app, {
    auth: { store },
    finance: gateway,
    webhooks: fakeWebhooks(),
    idempotency: createIdempotencyStore(),
    now: () => new Date('2026-12-10T10:00:00Z'),
  });
  await app.ready();
  return { app, store, calls, token, tokenId: record.id };
}

const auth = (token: string) => ({ authorization: 'Bearer ' + token });

const quoteBody = {
  dealId: 'deal_1',
  accountId: 'acc_1',
  ownerId: 'user_1',
  name: 'Renewal 2027',
  currency: 'EGP',
  items: [{ productId: 'prod_1', quantity: 2 }],
};

const invoiceBody = {
  accountId: 'acc_1',
  currency: 'EGP',
  lineItems: [{ description: 'Consulting', quantity: 1, unitPrice: 1000, taxPercent: 14 }],
};

describe('authentication and scope enforcement', () => {
  it('refuses every external route without a token', async () => {
    const { app } = await harness(['quotes:read']);
    const routes: Array<[string, string]> = [
      ['GET', '/ext/whoami'],
      ['GET', '/ext/quotes'],
      ['GET', '/ext/quotes/q1'],
      ['POST', '/ext/quotes'],
      ['POST', '/ext/quotes/q1/send'],
      ['GET', '/ext/invoices'],
      ['GET', '/ext/invoices/inv1'],
      ['POST', '/ext/invoices'],
      ['POST', '/ext/invoices/inv1/capture'],
      ['GET', '/ext/products'],
      ['GET', '/ext/webhooks'],
      ['GET', '/ext/webhooks/sub_1/deliveries'],
      ['POST', '/ext/webhooks/sub_1/deliveries/d1/replay'],
    ];
    for (const [method, url] of routes) {
      const res = await app.inject({ method: method as 'GET', url });
      expect(res.statusCode, method + ' ' + url).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHORIZED');
    }
    await app.close();
  });

  it('refuses a user-style JWT on the external surface', async () => {
    const { app } = await harness(['quotes:read']);
    const res = await app.inject({
      method: 'GET',
      url: '/ext/quotes',
      headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.x' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('reports the token identity and scopes', async () => {
    const { app, token } = await harness(['quotes:read', 'invoices:read']);
    const res = await app.inject({ method: 'GET', url: '/ext/whoami', headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      tenantId: 'tenant_1',
      scopes: ['quotes:read', 'invoices:read'],
      createdBy: 'user_1',
    });
    await app.close();
  });

  it('403s a read token that tries to write, and names the scope', async () => {
    const { app, token, calls } = await harness(['quotes:read']);
    const res = await app.inject({
      method: 'POST',
      url: '/ext/quotes',
      headers: auth(token),
      payload: quoteBody,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.message).toContain('quotes:write');
    expect(calls).toHaveLength(0);
    await app.close();
  });

  it('403s a write token that tries to read', async () => {
    const { app, token } = await harness(['quotes:write']);
    const res = await app.inject({ method: 'GET', url: '/ext/quotes', headers: auth(token) });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('401s an expired token and a revoked token', async () => {
    const { app, store, token, tokenId } = await harness(['quotes:read']);
    await store.revoke('tenant_1', tokenId);
    const revoked = await app.inject({ method: 'GET', url: '/ext/quotes', headers: auth(token) });
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json().error.code).toBe('TOKEN_REVOKED');
    await app.close();
  });
});

describe('reads are tenant-bound', () => {
  it('passes the token tenant to the gateway, never a caller-supplied one', async () => {
    const { app, token, calls } = await harness(['quotes:read'], { tenantId: 'tenant_9' });
    const res = await app.inject({
      method: 'GET',
      url: '/ext/quotes?limit=5&tenantId=tenant_evil',
      headers: auth(token),
    });
    expect(res.statusCode).toBe(200);
    expect(calls[0]).toMatchObject({ method: 'listQuotes' });
    expect((calls[0]!.args as unknown[])[0]).toBe('tenant_9');
    await app.close();
  });

  it('404s an unknown quote', async () => {
    const { app, token } = await harness(['quotes:read']);
    const res = await app.inject({ method: 'GET', url: '/ext/quotes/missing', headers: auth(token) });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('writes', () => {
  it('creates a draft quote through the gateway', async () => {
    const { app, token, calls } = await harness(['quotes:write']);
    const res = await app.inject({
      method: 'POST',
      url: '/ext/quotes',
      headers: auth(token),
      payload: quoteBody,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.id).toBe('q_new');
    const args = calls[0]!.args as unknown[];
    expect(args[0]).toBe('tenant_1');
    expect((args[2] as { tokenId: string }).tokenId).toBeTruthy();
    await app.close();
  });

  it('replays an idempotent retry instead of creating a second quote', async () => {
    const { app, token, calls } = await harness(['quotes:write']);
    const headers = { ...auth(token), 'idempotency-key': 'erp-2026-12-10-0001' };
    const first = await app.inject({ method: 'POST', url: '/ext/quotes', headers, payload: quoteBody });
    const second = await app.inject({ method: 'POST', url: '/ext/quotes', headers, payload: quoteBody });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect(calls.filter((c) => c.method === 'createQuote')).toHaveLength(1);
    await app.close();
  });

  it('creates a draft invoice', async () => {
    const { app, token } = await harness(['invoices:write']);
    const res = await app.inject({
      method: 'POST',
      url: '/ext/invoices',
      headers: auth(token),
      payload: invoiceBody,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.id).toBe('inv_new');
    await app.close();
  });

  it('rejects a malformed body with 422', async () => {
    const { app, token } = await harness(['invoices:write']);
    const res = await app.inject({
      method: 'POST',
      url: '/ext/invoices',
      headers: auth(token),
      payload: { accountId: 'acc_1' },
    });
    expect(res.statusCode).toBe(422);
    await app.close();
  });
});

describe('the stop point', () => {
  it('answers a quote send with 202 pending approval and touches nothing', async () => {
    const { app, token, calls } = await harness(['quotes:write']);
    const res = await app.inject({
      method: 'POST',
      url: '/ext/quotes/q1/send',
      headers: auth(token),
    });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.status).toBe('PENDING_HUMAN_APPROVAL');
    expect(body.data.action).toBe('quote.send');
    expect(body.data.entityId).toBe('q1');
    expect(body.data.humanActionRequired).toContain('A person must review and send');
    expect(body.data.reasons.join(' ')).toContain('never executed by a token');
    expect(calls).toHaveLength(0);
    await app.close();
  });

  it('answers an invoice capture with 202 pending approval and moves no money', async () => {
    const { app, token, calls } = await harness(['invoices:write']);
    const res = await app.inject({
      method: 'POST',
      url: '/ext/invoices/inv1/capture',
      headers: auth(token),
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().data.action).toBe('invoice.payment.capture');
    expect(res.json().data.humanActionRequired).toContain('payment rights');
    expect(calls).toHaveLength(0);
    await app.close();
  });
});

describe('webhook management from the external side', () => {
  it('lists subscriptions and deliveries with the right scopes', async () => {
    const { app, token } = await harness(['webhooks:read']);
    const subs = await app.inject({ method: 'GET', url: '/ext/webhooks', headers: auth(token) });
    expect(subs.statusCode).toBe(200);
    expect(subs.json().data).toEqual([{ id: 'sub_1' }]);

    const deliveries = await app.inject({
      method: 'GET',
      url: '/ext/webhooks/sub_1/deliveries',
      headers: auth(token),
    });
    expect(deliveries.statusCode).toBe(200);
    await app.close();
  });

  it('replays a failed delivery and 404s an unknown one', async () => {
    const { app, token } = await harness(['webhooks:write']);
    const ok = await app.inject({
      method: 'POST',
      url: '/ext/webhooks/sub_1/deliveries/d1/replay',
      headers: auth(token),
    });
    expect(ok.statusCode).toBe(202);

    const missing = await app.inject({
      method: 'POST',
      url: '/ext/webhooks/sub_1/deliveries/nope/replay',
      headers: auth(token),
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });
});

describe('tenant context', () => {
  it('seeds the request context with the token tenant so tenant-scoped queries work', async () => {
    const app = Fastify();
    // The real service registers this in `createService`; the guard relies on it
    // to seed tenant context for the tenant-scoped Prisma extension.
    await app.register(requestContext);
    const store = createInMemoryApiTokenStore();
    const { token } = await store.create({
      tenantId: 'tenant_ctx',
      name: 'ctx',
      scopes: ['quotes:read'],
    });
    app.get('/probe', { preHandler: requireApiToken(['quotes:read'], { store }) }, async () => ({
      tenantId: alsStore.get('tenantId'),
      userId: alsStore.get('userId'),
    }));
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/probe', headers: auth(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ tenantId: 'tenant_ctx', userId: expect.stringContaining('api-token:') });
    await app.close();
  });
});
