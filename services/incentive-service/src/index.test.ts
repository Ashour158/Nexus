import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { registerHealthRoutes } from '@nexus/service-utils';

/**
 * The health route, exercised in process, on no port.
 *
 * The previous version of this file probed http://localhost:3024/health and
 * returned early unless something was already listening, so in CI - where
 * nothing listens - it reported a pass it had never earned, and its one
 * assertion (body.status === 'ok') was a value registerHealthRoutes does not
 * return: the handler answers 'healthy' or 'degraded' and 200 or 503. A health
 * test that can only pass by not running is a green light wired to nothing.
 *
 * So: no probe, no early return, and both directions asserted.
 */
const SERVICE = 'incentive-service';

describe(`${SERVICE} health`, () => {
  it('answers 200 with status healthy when its checks pass', async () => {
    const app = Fastify();
    registerHealthRoutes(app, SERVICE, [async () => ({ name: 'database', ok: true, latencyMs: 1 })]);
    try {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('application/json');
      const body = res.json() as { status?: string; service?: string };
      expect(body.status).toBe('healthy');
      expect(body.service).toBe(SERVICE);
    } finally {
      await app.close();
    }
  });

  it('answers 503 with status degraded when a check fails', async () => {
    const app = Fastify();
    registerHealthRoutes(app, SERVICE, [async () => ({ name: 'database', ok: false, message: 'down' })]);
    try {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(503);
      const body = res.json() as { status?: string };
      expect(body.status).toBe('degraded');
    } finally {
      await app.close();
    }
  });
});
