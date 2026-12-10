/**
 * The portal's reject route, and the two things it must not do.
 *
 * A customer rejecting a quote used to post a mesh token at finance's user route
 * `/quotes/:id/reject`, which authorises a person by JWT with QUOTES.UPDATE. That
 * is a 401, so every rejection failed and the quote stayed SENT with the customer
 * told nothing. Accept had an internal counterpart; reject did not.
 *
 * The guards are what these tests cover, because they are what the route adds:
 * a tenant in the same predicate as the id (so a cross-tenant id is a 404 and not
 * a 403 that confirms the row exists), and a 400 rather than a default tenant when
 * the header is missing. The transition itself is finance's existing
 * `rejectQuote` use case, covered by its own suite.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerInternalPortalRoutes } from './internal-portal.routes.js';

// The route verifies against the shared verifier, which reads the process env.
const SERVICE_TOKEN = 'test-internal-token';

beforeAll(() => {
  process.env.INTERNAL_SERVICE_TOKEN = SERVICE_TOKEN;
});

function makePrisma() {
  return {
    quote: {
      findFirst: vi.fn(async (): Promise<unknown> => null),
    },
  };
}

async function buildApp(prisma: ReturnType<typeof makePrisma>) {
  const app = Fastify({ logger: false });
  await registerInternalPortalRoutes(app as never, prisma as never, {} as never);
  await app.ready();
  return app;
}

describe('POST /api/v1/internal/quotes/:id/reject', () => {
  it('answers 404 for another tenant\'s real id, and asks for it by id AND tenant', async () => {
    const prisma = makePrisma();
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/quotes/quote_other_tenant/reject',
      headers: { 'x-service-token': SERVICE_TOKEN, 'x-tenant-id': 'tenant_1' },
      payload: { reason: 'not the right fit' },
    });

    expect(res.statusCode).toBe(404);
    // The predicate, not a fetch followed by a check in code.
    expect(prisma.quote.findFirst).toHaveBeenCalledWith({
      where: { id: 'quote_other_tenant', tenantId: 'tenant_1' },
      select: { id: true, status: true },
    });
    await app.close();
  });

  it('answers 400 with no tenant header, and never looks the quote up', async () => {
    const prisma = makePrisma();
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/quotes/quote_1/reject',
      headers: { 'x-service-token': SERVICE_TOKEN },
      payload: { reason: 'not the right fit' },
    });

    expect(res.statusCode).toBe(400);
    expect(prisma.quote.findFirst).not.toHaveBeenCalled();
    await app.close();
  });

  it('answers 401 with no service token', async () => {
    const prisma = makePrisma();
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/quotes/quote_1/reject',
      headers: { 'x-tenant-id': 'tenant_1' },
      payload: { reason: 'not the right fit' },
    });

    expect(res.statusCode).toBe(401);
    expect(prisma.quote.findFirst).not.toHaveBeenCalled();
    await app.close();
  });

  it('answers 400 when the rejection carries no reason', async () => {
    const prisma = makePrisma();
    prisma.quote.findFirst.mockResolvedValue({ id: 'quote_1', status: 'SENT' });
    const app = await buildApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/quotes/quote_1/reject',
      headers: { 'x-service-token': SERVICE_TOKEN, 'x-tenant-id': 'tenant_1' },
      payload: { reason: '   ' },
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });
});
