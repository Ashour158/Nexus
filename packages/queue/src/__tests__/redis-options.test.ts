/**
 * The queue opts out of the platform Redis bounds on purpose.
 *
 * packages/service-utils/src/redis.ts now defaults every client to a bounded
 * retry budget, a connect timeout and a command deadline. Two of those would break
 * this queue: BullMQ needs a connection that survives reconnects, and a blocking
 * command (BRPOPLPUSH) sits idle for seconds by design, so a command deadline
 * would cut it off. That failure would not look like a failure - it would stall a
 * worker - so the opt-outs are asserted here rather than trusted.
 *
 * No Redis is needed: this reads the options the client was built with, which is
 * what ioredis and BullMQ act on.
 */
import { describe, expect, it } from 'vitest';
import { NexusQueue } from '../index.js';

describe('the queue client opts out of the platform Redis bounds', () => {
  it('keeps an unlimited retry budget and no command deadline', async () => {
    const queue = new NexusQueue('redis-options-test', { redisUrl: 'redis://127.0.0.1:6391' });
    const redis = (queue as unknown as { redis: { options: Record<string, unknown>; disconnect: () => void } }).redis;

    expect(redis.options.maxRetriesPerRequest).toBeNull();
    expect(redis.options.commandTimeout).toBe(0);

    try {
      await (queue as unknown as { queue: { close: () => Promise<void> } }).queue.close();
    } catch {
      /* closing a queue that never connected can reject; the client is what matters */
    }
    redis.disconnect();
  }, 15_000);
});
