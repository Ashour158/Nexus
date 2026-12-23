import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const state: { app?: FastifyInstance } = {};
  const index = {
    search: vi.fn().mockResolvedValue({ hits: [], estimatedTotalHits: 0 }),
  };
  const meili = {
    health: vi.fn().mockResolvedValue({ status: 'available' }),
    index: vi.fn(() => index),
  };

  return {
    state,
    index,
    meili,
    setupIndexes: vi.fn().mockResolvedValue(undefined),
    startIndexerConsumer: vi.fn().mockResolvedValue(undefined),
    startService: vi.fn(
      async (
        app: FastifyInstance,
        _port: number,
        registerRoutes: (app: FastifyInstance) => Promise<void>
      ) => {
        state.app = app;
        await registerRoutes(app);
      }
    ),
  };
});

vi.mock('@nexus/service-utils/tracing', () => ({
  startTracing: vi.fn(),
}));

vi.mock('@nexus/service-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nexus/service-utils')>();
  return {
    ...actual,
    startService: harness.startService,
  };
});

vi.mock('../meilisearch.js', () => ({
  createMeilisearchClient: vi.fn(() => harness.meili),
}));

vi.mock('../indexes/setup.js', () => ({
  setupIndexes: harness.setupIndexes,
}));

vi.mock('../consumers/indexer.consumer.js', () => ({
  startIndexerConsumer: harness.startIndexerConsumer,
}));

vi.mock('../graphql/index.js', () => ({
  registerGraphQL: vi.fn().mockResolvedValue(undefined),
}));

describe('search-service', () => {
  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', '12345678901234567890123456789012');
    vi.stubEnv('AUTH_JWKS_URL', '');
    vi.stubEnv('REDIS_URL', '');
    await import('../index.js');
  }, 30_000);

  afterAll(async () => {
    await harness.state.app?.close();
    vi.unstubAllEnvs();
  });

  it('reports healthy when Meilisearch is available', async () => {
    const app = harness.state.app;
    expect(app).toBeDefined();

    const response = await app!.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'healthy',
      service: 'search-service',
    });
    expect(harness.meili.health).toHaveBeenCalled();
  });

  it('queries the scoped list routes under the caller identity without exposing indexed rows', async () => {
    const app = harness.state.app!;
    const token = (app as any).jwt.sign({
      sub: 'user_1',
      tenantId: 'tenant_1',
      permissions: ['*'],
      roles: ['ADMIN'],
    });

    const scoped = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => Response.json({
      data:{ data:String(url).includes('/contacts?') ? [{id:'one',firstName:'Acme',privateField:'redact'}] : [], total:String(url).includes('/contacts?') ? 1 : 0, hits:[] }
    }));
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/search?q=acme',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        deals: [],
        contacts: [{id:'one',firstName:'Acme'}],
        accounts: [],
        leads: [],
        total: 1,
      },
    });
    expect(harness.meili.index).not.toHaveBeenCalled();
    expect(response.body).not.toContain('privateField');
    for (const type of ['accounts','leads','contacts','deals']) {
      const match=scoped.mock.calls.find(([input])=>String(input).includes('/'+type+'?'));
      expect(match?.[1]?.headers).toMatchObject({authorization:'Bearer '+token});
    }
    scoped.mockRestore();
  });
});
