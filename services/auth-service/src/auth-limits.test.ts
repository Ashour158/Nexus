import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { globalErrorHandler } from '@nexus/service-utils';
import { registerDeskAgentRoutes } from './routes/desk-agents.routes.js';
import { expect, it, vi } from 'vitest';
import { registerAuthLimits } from './auth-limits.js';

it('enforces endpoint limits without charging unrelated directory reads', async () => {
  const app = Fastify();
  try {
    app.setErrorHandler(globalErrorHandler);
    await registerAuthLimits(app);
    app.post('/api/v1/auth/login', async () => ({ success: true }));
    app.get('/api/v1/me/workspace-navigation', async () => ({ data: {} }));
    for (let i = 0; i < 10; i++) {
      expect((await app.inject({method:'POST', url:'/api/v1/auth/login'})).statusCode).toBe(200);
    }
    expect((await app.inject({method:'POST', url:'/api/v1/auth/login'})).statusCode).toBe(429);
    expect((await app.inject('/api/v1/me/workspace-navigation')).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});

it('keeps the shared per-user limit without pooling sessions behind the proxy', async () => {
  const app = Fastify();
  try {
    app.setErrorHandler(globalErrorHandler);
    await app.register(rateLimit, {
      global: true, max: 300, timeWindow: '1 minute',
      keyGenerator: req => String(req.headers.authorization),
      allowList: req => req.url.endsWith('/auth/login'),
    });
    await registerAuthLimits(app);
    app.get('/api/v1/auth/session-state', async () => ({ success: true }));
    app.post('/api/v1/auth/login', async () => ({ success: true }));
    const read = (actor: string) => app.inject({url:'/api/v1/auth/session-state',headers:{authorization:actor}});
    for (let i=0; i<300; i++) expect((await read('one')).statusCode).toBe(200);
    expect((await read('one')).statusCode).toBe(429);
    expect((await read('two')).statusCode).toBe(200);
    for (let i=0; i<10; i++) {
      expect((await app.inject({method:'POST',url:'/api/v1/auth/login'})).statusCode).toBe(200);
    }
    expect((await app.inject({method:'POST',url:'/api/v1/auth/login'})).statusCode).toBe(429);
  } finally { await app.close(); }
});

it('isolates unverified Desk traffic and checks each trusted request independently', async () => {
  const app = Fastify();
  const token = 'test-only'.repeat(5);
  vi.stubEnv('DESK_AGENT_ACCESS_TOKEN', token);
  try {
    app.setErrorHandler(globalErrorHandler);
    await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
    await registerAuthLimits(app);
    await registerDeskAgentRoutes(app, {} as never);
    const read = (value: string) => app.inject({
      method: 'POST', url: '/api/v1/internal/desk/agent-access',
      headers: { 'x-service-token': value }, payload: {},
    });
    for (let i = 0; i < 5; i++) expect((await read('wrong')).statusCode).toBe(401);
    expect((await read('wrong')).statusCode).toBe(429);
    // Invalid payloads must still reach validation, without a cached grant.
    for (let i = 0; i < 12; i++) expect((await read(token)).statusCode).toBe(400);
  } finally {
    vi.unstubAllEnvs();
    await app.close();
  }
});
