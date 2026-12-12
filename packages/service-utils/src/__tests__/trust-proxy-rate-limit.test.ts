/**
 * The rate limiter's address bucket is only as good as the address.
 *
 * These two cases exist because the product's public surfaces - the quote portal,
 * the CSAT link, the deal room - carry no JWT, so the limiter's keyGenerator falls
 * back to req.ip (server.ts). If req.ip is client-supplied, a caller walks a token
 * range with a fresh bucket per guess and the bound is decorative.
 *
 * Both cases fail against `trustProxy: true`:
 *   1. distinct tokens from one address must share one bucket and be refused;
 *   2. a spoofed X-Forwarded-For must not buy a fresh bucket.
 *
 * The second is the one `true` gets wrong: it takes the left-most X-Forwarded-For
 * entry, which is whatever the client sent, instead of the address the trusted hop
 * appended.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createService } from '../server.js';

const PUBLIC_PREFIX = '/api/v1/portal';

let app: FastifyInstance;
let url: string;
const previousMax = process.env.RATE_LIMIT_MAX;
const previousHops = process.env.TRUST_PROXY_HOPS;

beforeAll(async () => {
  // A limit of three makes the bucket observable in a handful of requests.
  process.env.RATE_LIMIT_MAX = '3';
  process.env.TRUST_PROXY_HOPS = '1';

  app = await createService({
    name: 'rate-limit-probe-service',
    port: 0,
    jwtSecret: 'x'.repeat(40),
    corsOrigins: ['http://localhost:3000'],
    publicPrefixes: [PUBLIC_PREFIX],
  });
  app.get(`${PUBLIC_PREFIX}/:token`, async () => ({ ok: true }));
  await app.listen({ port: 0, host: '127.0.0.1' });

  const address = app.server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no listening address');
  url = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app.close();
  if (previousMax === undefined) delete process.env.RATE_LIMIT_MAX;
  else process.env.RATE_LIMIT_MAX = previousMax;
  if (previousHops === undefined) delete process.env.TRUST_PROXY_HOPS;
  else process.env.TRUST_PROXY_HOPS = previousHops;
});

/** One request as the edge would deliver it: the trusted hop appended the peer. */
function get(token: string, forwardedFor?: string) {
  const headers: Record<string, string> = {};
  if (forwardedFor !== undefined) headers['x-forwarded-for'] = forwardedFor;
  return fetch(`${url}${PUBLIC_PREFIX}/${token}`, { headers });
}

describe('the address bucket bounds token enumeration', () => {
  it('refuses many distinct tokens from one address', async () => {
    // A token range walked from one address: every request carries a different
    // token, so a token-keyed bucket would hand out a fresh allowance each time.
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await get(`tok-${i}`, '203.0.113.9')).status);
    }

    expect(statuses.slice(0, 3)).toEqual([200, 200, 200]);
    expect(statuses.slice(3)).toEqual([429, 429, 429]);
  });

  it('a spoofed X-Forwarded-For does not buy a fresh bucket', async () => {
    // The client sends its own X-Forwarded-For; the trusted hop appends the real
    // peer. With trustProxy at a hop count the service reads the appended address,
    // so both requests land in the same bucket. With trustProxy: true it reads the
    // spoof and the second request is served.
    // A different real peer from the first case, so this bucket starts empty.
    const first = await get('spoof-a', '198.51.100.7, 192.0.2.55');
    const second = await get('spoof-b', '198.51.100.8, 192.0.2.55');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const third = await get('spoof-c', '198.51.100.9, 192.0.2.55');
    const fourth = await get('spoof-d', '198.51.100.10, 192.0.2.55');
    // Bucket is three: the two above plus this one exhaust it, and the fourth is
    // refused despite carrying a different spoofed address again.
    expect(third.status).toBe(200);
    expect(fourth.status).toBe(429);
  });
});
