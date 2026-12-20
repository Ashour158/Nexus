import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startConsumerWithRetry } from '../consumer-retry.js';

describe('startConsumerWithRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('recovers after a prolonged topic outage and stops exactly once', async () => {
    const consumer = { disconnect: vi.fn(async () => {}) };
    let ready = false;
    const start = vi.fn(async () => {
      if (!ready) throw new Error('UNKNOWN_TOPIC_OR_PARTITION');
      return consumer;
    });
    const handle = await startConsumerWithRetry({ name: 'campaign', start, log: { warn: vi.fn() } });
    await vi.advanceTimersByTimeAsync(360_000);
    expect(start.mock.calls.length).toBeGreaterThan(10);
    ready = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(handle.getConsumer()).toBe(consumer);
    await handle.stop();
    expect(consumer.disconnect).toHaveBeenCalledOnce();
  });

  it('connects immediately on attempt 1 and disconnects on stop()', async () => {
    const disconnect = vi.fn(async () => {});
    const consumer = { disconnect };
    const start = vi.fn(async () => consumer);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const handle = await startConsumerWithRetry({
      name: 'Test consumer',
      start,
      log,
      initialDelayMs: 100,
    });

    expect(start).toHaveBeenCalledTimes(1);
    expect(handle.getConsumer()).toBe(consumer);
    expect(log.info).toHaveBeenCalledTimes(1);

    await handle.stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(handle.getConsumer()).toBeNull();
  });

  it('retries with exponential backoff and recovers when Kafka becomes ready', async () => {
    const disconnect = vi.fn(async () => {});
    const consumer = { disconnect };
    const start = vi
      .fn()
      .mockRejectedValueOnce(new Error('This server does not host this topic-partition'))
      .mockRejectedValueOnce(new Error('Broker not ready'))
      .mockResolvedValueOnce(consumer);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const handle = await startConsumerWithRetry({
      name: 'Recovery consumer',
      start,
      log,
      initialDelayMs: 100,
      maxDelayMs: 1000,
      maxAttempts: 5,
    });

    // Attempt 1 failed immediately; HTTP boot is not blocked.
    expect(start).toHaveBeenCalledTimes(1);
    expect(handle.getConsumer()).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);

    // Attempt 2 after 100ms
    await vi.advanceTimersByTimeAsync(100);
    expect(start).toHaveBeenCalledTimes(2);
    expect(handle.getConsumer()).toBeNull();

    // Attempt 3 after 200ms -> succeeds
    await vi.advanceTimersByTimeAsync(200);
    expect(start).toHaveBeenCalledTimes(3);
    expect(handle.getConsumer()).toBe(consumer);
    expect(log.info).toHaveBeenCalledTimes(1);

    await handle.stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('cancels pending retries cleanly when stop() is called during backoff', async () => {
    const start = vi.fn().mockRejectedValue(new Error('Kafka down'));
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const handle = await startConsumerWithRetry({
      name: 'Stopped consumer',
      start,
      log,
      initialDelayMs: 100,
      maxAttempts: 5,
    });

    expect(start).toHaveBeenCalledTimes(1);
    await handle.stop();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('stops retrying and logs error after maxAttempts is exhausted', async () => {
    const start = vi.fn().mockRejectedValue(new Error('Permanent error'));
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await startConsumerWithRetry({
      name: 'Exhausted consumer',
      start,
      log,
      initialDelayMs: 50,
      maxDelayMs: 100,
      maxAttempts: 3,
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(start).toHaveBeenCalledTimes(3);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});
