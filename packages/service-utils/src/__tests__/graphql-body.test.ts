/**
 * The helper that a service moves onto gets the test that would have caught the
 * drained-body defect: a JSON POST must reach yoga with its bytes intact.
 */
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { handleGraphQLRequest, installGraphQLBodyCapture } from '../graphql.js';

function app(seen: { body?: string; nodeAdapter?: boolean }) {
  const f = Fastify({ logger: false });
  installGraphQLBodyCapture(f);
  const yoga = {
    handleRequest: async (request: Request) => {
      seen.body = await request.text();
      return new Response(JSON.stringify({ data: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    handleNodeRequestAndResponse: async () => {
      seen.nodeAdapter = true;
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    },
  };
  f.route({
    url: '/graphql',
    method: ['POST', 'GET', 'OPTIONS'],
    handler: async (req, reply) => handleGraphQLRequest(yoga as never, req, reply),
  });
  return f;
}

describe('handleGraphQLRequest', () => {
  it('gives yoga the POST body Fastify already parsed', async () => {
    const seen: { body?: string } = {};
    const f = app(seen);
    const res = await f.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ query: 'mutation { logout }' }),
    });
    await f.close();
    expect(seen.body).toBe('{"query":"mutation { logout }"}');
    expect(res.statusCode).toBe(200);
  });

  it('leaves a GET on the node adapter', async () => {
    const seen: { body?: string; nodeAdapter?: boolean } = {};
    const f = app(seen);
    const res = await f.inject({ method: 'GET', url: '/graphql?query=%7B__typename%7D' });
    await f.close();
    expect(seen.nodeAdapter).toBe(true);
    expect(res.statusCode).toBe(200);
  });
});
