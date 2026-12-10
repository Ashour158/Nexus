/**
 * A service must listen with no broker reachable, and must say so.
 *
 * These tests exist because the defect they guard is a startup ordering one: a
 * connect that throws before `listen` turns `restart: always` into a crash loop,
 * and a crash loop turns a first deploy into a deploy that never completes. The
 * first test is the one that matters — a connect that never settles must not stop
 * the process from serving, and must not take longer than the deadline to say so.
 */
import { describe, expect, it, vi } from 'vitest';
import { connectWithDeadline } from '../startup-deadline.js';

const noopLog = { info: vi.fn(), warn: vi.fn() };

describe('connectWithDeadline', () => {
  it('releases the caller within the deadline when the dependency never answers', async () => {
    const never = new Promise<void>(() => {});
    const startedAt = Date.now();

    const handle = await connectWithDeadline({
      connect: () => never,
      deadlineMs: 40,
      label: 'kafka producer',
      log: noopLog,
    });

    const elapsedMs = Date.now() - startedAt;
    expect(handle.state).toBe('pending');
    expect(elapsedMs).toBeGreaterThanOrEqual(20);
    expect(elapsedMs).toBeLessThan(1_000);
    // It warned rather than stayed silent.
    expect(noopLog.warn).toHaveBeenCalled();
    handle.stop();
  });

  it('reports connected when the dependency answers inside the deadline', async () => {
    const handle = await connectWithDeadline({
      connect: async () => {},
      deadlineMs: 500,
      label: 'kafka producer',
      log: noopLog,
    });

    expect(handle.state).toBe('connected');
    expect(handle.attempts).toBe(1);
    await expect(handle.whenConnected()).resolves.toBeUndefined();
  });

  it('keeps retrying in the background and settles once the dependency comes up', async () => {
    let calls = 0;
    const handle = await connectWithDeadline({
      connect: async () => {
        calls += 1;
        if (calls < 3) throw new Error('ECONNREFUSED');
        return;
      },
      deadlineMs: 20,
      retryInitialDelayMs: 5,
      retryMaxDelayMs: 20,
      label: 'kafka producer',
      log: noopLog,
    });

    expect(handle.state).toBe('pending');
    await handle.whenConnected();
    expect(handle.state).toBe('connected');
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('stops retrying on stop(), and never rejects', async () => {
    let calls = 0;
    const handle = await connectWithDeadline({
      connect: async () => {
        calls += 1;
        throw new Error('ECONNREFUSED');
      },
      deadlineMs: 20,
      retryInitialDelayMs: 5,
      retryMaxDelayMs: 5,
      label: 'kafka producer',
      log: noopLog,
    });

    handle.stop();
    const callsAtStop = calls;
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(callsAtStop);
    expect(handle.state).toBe('stopped');
  });

  it('reports a late success from the first attempt rather than staying pending', async () => {
    let resolveConnect: (() => void) | undefined;
    const handle = await connectWithDeadline({
      connect: () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve;
        }),
      deadlineMs: 20,
      retryInitialDelayMs: 1_000,
      label: 'kafka producer',
      log: noopLog,
    });

    expect(handle.state).toBe('pending');
    resolveConnect?.();
    await handle.whenConnected();
    expect(handle.state).toBe('connected');
  });
});
