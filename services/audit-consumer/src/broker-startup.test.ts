import { afterEach, describe, it, expect, vi } from 'vitest';
import { startConsumerUnderDeadline } from './broker-startup.js';

/** A connect that never settles: no broker exists, and none is coming. */
const neverConnects = (): Promise<void> => new Promise<void>(() => {});

const flush = async (ms = 20): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms));
};

describe('startConsumerUnderDeadline', () => {
  it('releases the caller within the deadline when no broker is reachable', async () => {
    const startedAt = Date.now();
    const startup = await startConsumerUnderDeadline({
      connect: neverConnects,
      subscribeAndRun: vi.fn(async () => {}),
      deadlineMs: 30,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const elapsed = Date.now() - startedAt;

    // The boot sequence stops waiting on the broker. This is what let index.ts
    // reach startService and listen instead of throwing before it.
    expect(elapsed).toBeLessThan(1_000);
    expect(startup.broker.state).toBe('pending');
    expect(startup.isSubscribed()).toBe(false);
    startup.broker.stop();
  });

  it('reports not-connected with the attempt count instead of ok', async () => {
    const startup = await startConsumerUnderDeadline({
      connect: neverConnects,
      subscribeAndRun: vi.fn(async () => {}),
      deadlineMs: 30,
      log: { info: vi.fn(), warn: vi.fn() },
    });

    const health = startup.health();
    expect(health.ok).toBe(false);
    expect(health.name).toBe('kafka-consumer');
    expect(startup.broker.attempts).toBeGreaterThanOrEqual(1);
    expect(health.message).toContain(`${startup.broker.attempts} attempt`);
    expect(health.message).toContain('retrying in the background');
    startup.broker.stop();
  });

  it('subscribes once the broker appears, and only then reports ok', async () => {
    let calls = 0;
    const subscribeAndRun = vi.fn(async () => {});

    const startup = await startConsumerUnderDeadline({
      // Down at boot, up on the retry.
      connect: async () => {
        calls += 1;
        if (calls < 2) throw new Error('ECONNREFUSED');
      },
      subscribeAndRun,
      deadlineMs: 5,
      retryInitialDelayMs: 1,
      sleep: async () => {},
      log: { info: vi.fn(), warn: vi.fn() },
    });

    // The connect succeeded in the background, so the subscription follows it.
    await vi.waitFor(() => expect(subscribeAndRun).toHaveBeenCalledTimes(1));
    expect(startup.broker.state).toBe('connected');
    expect(startup.isSubscribed()).toBe(true);
    expect(startup.health()).toEqual({ name: 'kafka-consumer', ok: true });
    startup.broker.stop();
  });

  it('does not subscribe on shutdown, when stop() releases the same promise', async () => {
    const subscribeAndRun = vi.fn(async () => {});
    const startup = await startConsumerUnderDeadline({
      connect: neverConnects,
      subscribeAndRun,
      deadlineMs: 5,
      retryInitialDelayMs: 10_000,
      log: { info: vi.fn(), warn: vi.fn() },
    });

    startup.broker.stop();
    await flush();

    expect(subscribeAndRun).not.toHaveBeenCalled();
    expect(startup.health().ok).toBe(false);
    expect(startup.health().message).toBe('kafka consumer stopped');
  });
});

describe('subscription recovery after Kafka connects', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('backs off on a cold topic, caps retries and becomes healthy only after run resolves', async () => {
    vi.useFakeTimers();
    const connect = vi.fn(async () => {});
    const coldTopic = Object.assign(new Error('This server does not host this topic-partition'), {
      code: 3, retriable: true,
    });
    let finish!: () => void;
    const running = new Promise<void>(resolve => { finish = resolve; });
    const subscribeAndRun = vi.fn(() => running)
      .mockRejectedValueOnce(coldTopic)
      .mockRejectedValueOnce(coldTopic)
      .mockRejectedValueOnce(coldTopic);
    const startup = await startConsumerUnderDeadline({
      connect, subscribeAndRun, retryInitialDelayMs: 10, retryMaxDelayMs: 15,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(startup.health().message).toContain('topic-partition');
    expect(startup.health().ok).toBe(false);
    for (const [i, delay] of [10, 15, 15].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(subscribeAndRun).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(subscribeAndRun).toHaveBeenCalledTimes(4);
    expect(startup.isSubscribed()).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(500);
    expect(startup.health().ok).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(subscribeAndRun).toHaveBeenCalledTimes(4);
    startup.broker.stop();
    expect(startup.isSubscribed()).toBe(false);
    expect(startup.health().message).toContain('stopped');
  });

  it('cancels a pending subscription retry when stopped after connection', async () => {
    vi.useFakeTimers();
    const subscribeAndRun = vi.fn().mockRejectedValue(new Error('no leader'));
    const startup = await startConsumerUnderDeadline({ connect: async () => {}, subscribeAndRun });
    await vi.advanceTimersByTimeAsync(0);
    startup.broker.stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(subscribeAndRun).toHaveBeenCalledTimes(1);
    expect(startup.health().message).toContain('stopped');
  });
});
