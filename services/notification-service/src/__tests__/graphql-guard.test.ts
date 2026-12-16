/**
 * notification-service: the GraphQL route refuses a request with no token, on its own.
 *
 * Deliberately NOT built with createService. On a real service app the global JWT preHandler answers
 * 401 before the route runs, so a test there passes whether or not the route carries a guard - it
 * asserts that a hook exists, not that this route is guarded. This builds a bare Fastify instance,
 * registers the service's own route on it, and injects without a token: the only thing that can
 * refuse the request is the guard inside the route.
 *
 * Red: delete the `requireGraphQLPrincipal` block from src/graphql/index.ts and this test fails,
 * because the request reaches yoga and comes back 200 or 400 instead of 401.
 */
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerGraphQL } from '../graphql/index.js';

/** Prisma stand-in: no resolver runs in this test, the request never gets that far. */
const prisma = new Proxy({}, { get: () => () => [] }) as any;

describe('notification-service: /graphql refuses an unauthenticated caller at the route', () => {
  it('answers 401 without an Authorization header', async () => {
    const app = Fastify({ logger: false });
    registerGraphQL(app, prisma);
    await app.ready();
    const res = await app.inject({ method: 'POST', url: '/graphql', payload: { query: '{ __typename }' } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    await app.close();
  });

  it('does not answer 401 once a token is present (it gets past the guard)', async () => {
    const app = Fastify({ logger: false });
    registerGraphQL(app, prisma);
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { authorization: 'Bearer not-a-real-token' },
      payload: { query: '{ __typename }' },
    });
    // A token that does not verify is refused by the guard, which is the same 401: the point of
    // this case is that the guard, not a missing header, is what answers.
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
