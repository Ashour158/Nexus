import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { registerMetadataHealthRoutes } from './health.routes.js';
import { createMetadataClients } from '../prisma.js';

describe('health routes', () => {
  it('GET /health returns healthy status', async () => {
    const app = Fastify();
    registerMetadataHealthRoutes(app);
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('healthy');
    expect(body.service).toBe('metadata-service');
  });
});

/**
 * The probe asks whether the database answers. That question has no tenant in it,
 * so it must not be asked through a client that requires one.
 *
 * Against the wiring this replaces - the tenant-scoped client handed to
 * registerMetadataHealthRoutes - the first assertion below fails with 503 and the
 * check message "database ran with no tenant in scope", which is what
 * metadata-service did on every poll of the 2026-12-12 cold start while /metrics
 * answered 200 on the same process. Restoring that wiring turns this red.
 */
describe('health wiring', () => {
  const baseClient = () => ({ $queryRaw: async () => [{ ok: 1 }] });

  it('answers the database check on a client that does not require a tenant', async () => {
    const clients = createMetadataClients(baseClient as never);
    const app = Fastify();
    registerMetadataHealthRoutes(app, clients.healthPrisma);

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body).checks).toEqual([
      expect.objectContaining({ name: 'database', status: 'pass' }),
    ]);

    // Readiness is a separate endpoint and carries the same checks, so it must
    // answer for the same reason rather than for a different one.
    const ready = await app.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(200);
  });

  it('the request-scoped client is a different client, and it does require one', async () => {
    const clients = createMetadataClients(baseClient as never);
    expect(clients.healthPrisma).not.toBe(clients.prisma);

    // The other half of the same fact: the client the routes use refuses without
    // a tenant, so the two cannot be swapped without this test noticing.
    const app = Fastify();
    registerMetadataHealthRoutes(app, clients.prisma);
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    // Two things the message has to keep doing, because a refusal that does not explain
    // itself is what a cold start at three in the morning cannot use: name the cause
    // (the tenant-scoped client), and say the fix (pass the raw client).
    const message = String(JSON.parse(res.body).checks[0].message);
    expect(message).toContain('tenant-scoped client');
    expect(message).toContain('raw client');
  });
});
