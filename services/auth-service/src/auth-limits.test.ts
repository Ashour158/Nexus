import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { globalErrorHandler } from '@nexus/service-utils';
import { expect, it } from 'vitest';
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
