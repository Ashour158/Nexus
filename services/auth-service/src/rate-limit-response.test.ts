import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { globalErrorHandler } from '@nexus/service-utils';
import { expect, it } from 'vitest';
import { rateLimitResponse } from './rate-limit-response.js';

it('preserves HTTP 429 and retry guidance through the shared handler', async () => {
  const app = Fastify();
  try {
    app.setErrorHandler(globalErrorHandler);
    await app.register(rateLimit, {
      global: true,
      max: 1,
      timeWindow: '1 minute',
      errorResponseBuilder: (_req, context) => rateLimitResponse(context.after),
    });
    app.get('/directory', async () => ({ success: true, data: [] }));
    expect((await app.inject('/directory')).statusCode).toBe(200);
    const limited = await app.inject('/directory');
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
