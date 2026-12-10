/**
 * A JSON-bodied POST to /graphql must reach a resolver.
 *
 * WHY THIS SUITE EXISTS: graphql-yoga's node adapter reads the raw request
 * stream, and Fastify's JSON parser has already drained it, so every POST to
 * /graphql answered 400 "POST body sent invalid JSON" before any resolver ran.
 * Every GraphQL mutation in every service was unreachable; GET kept working,
 * which is why nothing noticed. No test in this repo POSTed to /graphql.
 *
 * `mutation { logout }` is the probe because its resolver touches no database: a
 * `data.logout` key in the response is proof that a resolver ran, not proof that
 * a request was accepted.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createAuthPrisma } from '../prisma.js';
import { registerGraphQL } from '../graphql/index.js';

const keyStore = {
  verify: async () => {
    throw new Error('no token in these tests');
  },
  sign: async () => 'unused',
} as any;

async function build() {
  const app = Fastify({ logger: false });
  await registerGraphQL(app, createAuthPrisma() as any, keyStore);
  return app;
}

describe('POST /graphql carries its body to the resolver', () => {
  it('runs a mutation and returns the resolver result', async () => {
    const app = await build();
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ query: 'mutation { logout }' }),
    });
    await app.close();
    const body = res.json() as { data?: { logout?: boolean }; errors?: { message: string }[] };
    expect(body.errors?.map((e) => e.message) ?? []).toEqual([]);
    expect(body.data?.logout).toBe(true);
    expect(res.statusCode).toBe(200);
  });

  it('still answers a GET query on the same registration', async () => {
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/graphql?query=%7B__typename%7D' });
    await app.close();
    const body = res.json() as { data?: { __typename?: string } };
    expect(body.data?.__typename).toBe('Query');
    expect(res.statusCode).toBe(200);
  });
});

describe('the sweep holds', () => {
  // The registration is duplicated in every service, so this guard is what keeps a
  // twenty-eighth copy from arriving broken. metadata-service is the one service
  // whose handler already differs: it hit this defect first and passes req.body
  // into yoga.handleNodeRequest directly.
  it('every service either tees the body or documents its own fix', () => {
    const root = join(__dirname, '..', '..', '..', '..');
    const offenders: string[] = [];
    for (const dir of readdirSync(join(root, 'services'))) {
      const file = join(root, 'services', dir, 'src', 'graphql', 'index.ts');
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8');
      if (!text.includes("url: '/graphql'")) continue;
      if (!text.includes('rawBody') && !text.includes('yoga.handleNodeRequest({')) offenders.push(dir);
    }
    expect(offenders).toEqual([]);
  });
});
