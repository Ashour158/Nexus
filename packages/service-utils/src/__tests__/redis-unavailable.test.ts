/**
 * An unavailable Redis must fail the request, not hang it.
 *
 * There is no mock here on purpose. The tests below build the real service with
 * the real Redis client pointed at a port nothing listens on, because the defect
 * they guard was invisible to every mocked harness: a command queued behind a
 * connection that is not up waits for the connection attempt to give up, which
 * measured 10,527 ms per request before this patch. That is the launch-day shape —
 * a Redis blip on a fresh host turning every request into a ten-second stall.
 *
 * The second test is the one that matters: an authenticated request against a
 * closed Redis port, through the shared service factory that registers the
 * rate-limit store. Reverting the bounds in ../redis.ts and the store's offline
 * queue in ../server.ts makes the request miss the budget (10,527 ms measured);
 * scripts/verify-redis-bounds-control.sh does exactly that and asserts the red.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createRedisClient,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_MAX_RETRIES_PER_REQUEST,
} from '../redis.js';
import { createService } from '../server.js';

// Nothing listens here. If something did, the test would prove nothing.
const CLOSED_REDIS_URL = 'redis://127.0.0.1:6391';

const originalRedisUrl = process.env.REDIS_URL;
const originalAuditTrail = process.env.AUDIT_TRAIL;
const originalLogLevel = process.env.LOG_LEVEL;
const clients: Array<ReturnType<typeof createRedisClient>> = [];

beforeAll(() => {
  process.env.REDIS_URL = CLOSED_REDIS_URL;
  process.env.AUDIT_TRAIL = 'off';
  process.env.LOG_LEVEL = 'silent';
});

afterEach(() => {
  while (clients.length) clients.pop()!.disconnect();
});

afterAll(() => {
  if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = originalRedisUrl;
  if (originalAuditTrail === undefined) delete process.env.AUDIT_TRAIL;
  else process.env.AUDIT_TRAIL = originalAuditTrail;
  if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = originalLogLevel;
});

describe('createRedisClient bounds every caller by default', () => {
  it('bounds a bare client', () => {
    const client = createRedisClient();
    clients.push(client);

    expect(client.options.maxRetriesPerRequest).toBe(DEFAULT_MAX_RETRIES_PER_REQUEST);
    expect(client.options.connectTimeout).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
    // A connection that is up and stops answering is not covered by the other
    // two: ioredis never retries a command it has already sent.
    expect(client.options.commandTimeout).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
  });

  it('keeps an explicit maxRetriesPerRequest: null, which BullMQ needs', () => {
    // packages/queue asks for a blocking connection that survives reconnects. A
    // default that overrode it would break the queue silently rather than loudly,
    // so the intent is asserted here instead of trusted.
    const client = createRedisClient({ maxRetriesPerRequest: null, enableReadyCheck: false });
    clients.push(client);

    expect(client.options.maxRetriesPerRequest).toBeNull();
    // A queue client must also be able to opt out of the command deadline: a
    // blocking BRPOPLPUSH is idle for seconds by design, and a deadline there
    // stalls a worker instead of failing a test. 0 is ioredis's "no deadline".
    const queueShape = createRedisClient({ maxRetriesPerRequest: null, commandTimeout: 0 });
    clients.push(queueShape);
    expect(queueShape.options.commandTimeout).toBe(0);
    // The bound that does not conflict with BullMQ still applies.
    expect(queueShape.options.connectTimeout).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
  });

  it('lets a caller choose its own bounds', () => {
    const client = createRedisClient({ maxRetriesPerRequest: 9, connectTimeout: 1234, commandTimeout: 4321 });
    clients.push(client);

    expect(client.options.maxRetriesPerRequest).toBe(9);
    expect(client.options.connectTimeout).toBe(1234);
    expect(client.options.commandTimeout).toBe(4321);
  });
});

describe('an authenticated request answers with Redis unavailable', () => {
  it('does not hang behind the rate-limit store', async () => {
    const app = await createService({
      name: 'redis-bounds-test',
      port: 0,
      jwtSecret: 'test-secret-test-secret-test-secret-0000',
      corsOrigins: ['http://localhost:3000'],
    });

    app.get('/api/v1/probe', async () => ({ ok: true }));
    await app.ready();

    const token = app.jwt.sign({
      sub: 'user-1',
      tenantId: 'tenant-a',
      email: 'probe@example.com',
      roles: ['ADMIN'],
      permissions: ['*'],
    });

    const startedAt = Date.now();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/probe',
      headers: { authorization: `Bearer ${token}` },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    // Measured with the bounds removed: 10,527 ms (ioredis's own connectTimeout).
    // With them the answer is immediate. The budget sits well inside that gap so a
    // regression fails loudly, and well above the few milliseconds the fix costs.
    expect(elapsedMs).toBeLessThan(2000);

    await app.close();
  }, 20_000);
});
