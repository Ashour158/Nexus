import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { processMessage } from '../conversation.service.js';
import { registerConversationsRoutes } from '../../routes/conversations.routes.js';

/**
 * The chatbot's outbound calls, driven through the real FSM.
 *
 * Every call used to go to another service's end-user route with
 * `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}` - a shared secret, not a JWT.
 * Each was 401'd and the 401 was read as data: "this visitor is not a contact",
 * "no products match", and in the quote path a reply that said a quote had been
 * created when the request had never been accepted by anything.
 *
 * These tests hold the contract that replaced it, against a stand-in that
 * enforces the production rule (a service token on /internal/*, nothing else),
 * and they assert the user-visible outcome rather than the transport: what the
 * visitor is told, and what a staff member can see afterwards.
 */

const TENANT = 'tenant-alpha';
const SERVICE_TOKEN = 'mesh-secret-for-tests';

process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
process.env.CRM_SERVICE_URL = 'http://crm.test';
process.env.FINANCE_SERVICE_URL = 'http://finance.test';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A stand-in that answers only the internal routes, like production would. */
function installFetch(opts: { productsStatus?: number } = {}): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
      const url = String(input);
      calls.push({
        url,
        method: init.method ?? 'GET',
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body,
      });
      if (url.includes('/api/v1/internal/contacts/lookup')) {
        return jsonResponse(200, { success: true, data: { id: 'contact-1', email: 'visitor@example.com' } });
      }
      if (url.includes('/internal/revenue/products')) {
        const status = opts.productsStatus ?? 200;
        if (status >= 400) return jsonResponse(status, { success: false, error: { code: 'BOOM' } });
        return jsonResponse(200, {
          success: true,
          data: [{ id: 'prod-1', name: 'Widget', listPrice: '10.00' }],
        });
      }
      return jsonResponse(404, { success: false, error: { code: 'NOT_FOUND' } });
    })
  );
  return calls;
}

function conversation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conv-1',
    tenantId: TENANT,
    channel: 'WHATSAPP',
    externalId: 'wa-1',
    state: 'COLLECTING_INFO',
    context: {},
    lastMessageAt: new Date('2026-12-10T03:00:00Z'),
    createdAt: new Date('2026-12-10T03:00:00Z'),
    updatedAt: new Date('2026-12-10T03:00:00Z'),
    ...overrides,
  } as never;
}

function noAuthorizationHeader(calls: Call[]): void {
  for (const call of calls) {
    const keys = Object.keys(call.headers).map((k) => k.toLowerCase());
    expect(keys, `${call.method} ${call.url} must not carry an Authorization header`).not.toContain(
      'authorization'
    );
  }
}

/** Only the keys the route asked for - so a missing `context: true` fails. */
function project(row: Record<string, unknown>, select: Record<string, boolean> | undefined) {
  if (!select) return row;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) out[key] = row[key];
  return out;
}

beforeEach(() => {
  process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('chatbot outbound calls go through the internal API', () => {
  it('resolves a visitor to a contact through crm and sends no Authorization header', async () => {
    const calls = installFetch();

    const result = await processMessage(conversation(), 'visitor@example.com', {} as never, null);

    expect(result.newState).toBe('PRODUCT_SEARCH');
    expect((result.updatedContext as { contactId?: string }).contactId).toBe('contact-1');

    const lookup = calls.find((c) => c.url.includes('/api/v1/internal/contacts/lookup'));
    expect(lookup).toBeDefined();
    expect(lookup?.url).toContain('email=visitor%40example.com');
    expect(lookup?.headers['x-service-token']).toBe(SERVICE_TOKEN);
    expect(lookup?.headers['x-tenant-id']).toBe(TENANT);
    noAuthorizationHeader(calls);
  });

  it('searches the price list with the search term on the internal route', async () => {
    const calls = installFetch();

    const result = await processMessage(
      conversation({ state: 'PRODUCT_SEARCH', context: { email: 'visitor@example.com' } }),
      'widget',
      {} as never,
      null
    );

    expect(result.newState).toBe('QUOTE_BUILDING');
    const search = calls.find((c) => c.url.includes('/internal/revenue/products'));
    expect(search?.url).toContain('search=widget');
    // finance-service mounts its internal revenue routes without the /api/v1
    // prefix (see registerInternalRevenueRoutes), so the path must be the bare
    // /internal/revenue/... one; with /api/v1 in front this call 404s.
    expect(search?.url).toContain('/internal/revenue/products');
    expect(search?.url).not.toContain('/api/v1/internal/revenue');
    expect(search?.headers['x-service-token']).toBe(SERVICE_TOKEN);
    noAuthorizationHeader(calls);
  });

  it('hands off when the price list call fails, instead of reporting no products', async () => {
    const calls = installFetch({ productsStatus: 500 });

    const result = await processMessage(
      conversation({ state: 'PRODUCT_SEARCH', context: {} }),
      'widget',
      {} as never,
      null
    );

    // The production symptom of the old code was this reply on a 401:
    // `Sorry, I couldn't find any products matching "widget".`
    expect(result.reply).not.toMatch(/couldn't find any products/i);
    expect(result.handoff).toBe(true);
    expect(result.newState).toBe('HANDED_OFF');
    noAuthorizationHeader(calls);
  });

  it('does not claim a quote was created, and does not call the quote route', async () => {
    const calls = installFetch();
    const lineItems = [
      { productId: 'prod-1', name: 'Widget', qty: 2, unitPrice: '10.00', discount: '0', total: '20.00' },
    ];

    const result = await processMessage(
      conversation({
        state: 'QUOTE_REVIEW',
        context: { name: 'Vera', lineItems, grandTotal: '20.00' },
      }),
      'YES',
      {} as never,
      null
    );

    expect(calls.some((c) => c.url.includes('/api/v1/quotes'))).toBe(false);
    expect(result.reply).not.toMatch(/created/i);
    expect(result.newState).toBe('HANDED_OFF');
    expect((result.updatedContext as { quoteRequestUnfinished?: boolean }).quoteRequestUnfinished).toBe(
      true
    );
    expect((result.updatedContext as { lineItems?: unknown[] }).lineItems).toHaveLength(1);
    noAuthorizationHeader(calls);
  });

  it('hands the request to a human: the staff list returns what the visitor asked for', async () => {
    installFetch();
    const lineItems = [
      { productId: 'prod-1', name: 'Widget', qty: 2, unitPrice: '10.00', discount: '0', total: '20.00' },
    ];

    // 1. The visitor builds a quote and says YES. The FSM stops and records it.
    const handedOff = await processMessage(
      conversation({
        state: 'QUOTE_REVIEW',
        context: { name: 'Vera', email: 'visitor@example.com', lineItems, grandTotal: '20.00' },
      }),
      'YES',
      {} as never,
      null
    );
    expect(handedOff.newState).toBe('HANDED_OFF');

    // 2. The row that the chatbot persists for that turn.
    const row = {
      id: 'conv-1',
      tenantId: TENANT,
      channel: 'WHATSAPP',
      externalId: 'wa-1',
      state: handedOff.newState,
      lastMessageAt: new Date('2026-12-10T03:00:00Z'),
      contactId: 'contact-1',
      leadId: null,
      visitorName: 'Vera',
      visitorEmail: 'visitor@example.com',
      context: handedOff.updatedContext,
      createdAt: new Date('2026-12-10T03:00:00Z'),
    };
    const prisma = {
      conversation: {
        count: vi.fn(async () => 1),
        findMany: vi.fn(async (args: { select?: Record<string, boolean> }) => [
          project(row, args.select),
        ]),
      },
    };

    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as unknown as { user: unknown }).user = {
        sub: 'user-staff',
        tenantId: TENANT,
        roles: ['OWNER'],
        permissions: ['settings:read'],
      };
    });
    await registerConversationsRoutes(app, prisma as never);

    // 3. A staff member opens the conversation list filtered to handoffs.
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/conversations?state=HANDED_OFF',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      data: Array<{
        state: string;
        visitorEmail?: string;
        context?: { lineItems?: Array<{ name?: string; qty?: number }> };
      }>;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0].state).toBe('HANDED_OFF');
    expect(body.data[0].visitorEmail).toBe('visitor@example.com');
    // Without `context` in the route's select this is undefined: the staff member
    // would see that someone wanted a quote but not what they wanted.
    expect(body.data[0].context?.lineItems?.[0]?.name).toBe('Widget');
    expect(body.data[0].context?.lineItems?.[0]?.qty).toBe(2);
    expect(prisma.conversation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: TENANT, state: 'HANDED_OFF' }),
      })
    );
  });
});
