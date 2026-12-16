/**
 * A tick that throws must not take the process with it.
 *
 * `sweep()` starts with the one deliberate cross-tenant read the poller makes, so it
 * is the first thing in a tick that can fail: the table is missing, a lock times out,
 * the connection is refused. The interval callback is `void sweep()`, so a rejection
 * there is unhandled, and an unhandled rejection is fatal on Node 20 - the service
 * restarts instead of skipping a minute. That is what happened to this service on the
 * cold start for 01819e5d: "Raw query failed ... table public.Activity does not exist"
 * and a restart one poll later.
 *
 * The doc comment on `startRemindersPoller` says a failed start "or any tick" can never
 * break the service. This test is that sentence, and it fails while it is untrue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRemindersPoller } from '../reminders.poller.js';

describe('reminders poller: a tick whose cross-tenant read throws', () => {
  const rejections: unknown[] = [];
  const onRejection = (err: unknown) => {
    rejections.push(err);
  };
  const warnings: unknown[][] = [];

  beforeEach(() => {
    rejections.length = 0;
    warnings.length = 0;
    process.on('unhandledRejection', onRejection);
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args);
    });
  });

  afterEach(() => {
    process.off('unhandledRejection', onRejection);
    vi.restoreAllMocks();
  });

  it('logs the failure, leaves the process alive, and the next tick still runs', async () => {
    const queryRaw = vi.fn(() =>
      Promise.reject(new Error('nexus_active_tenants: table public.Activity does not exist'))
    );
    const poller = startRemindersPoller({} as never, {} as never, {
      intervalMs: 5,
      rawPrisma: { $queryRaw: queryRaw } as never,
    });

    // Several ticks, plus time for a rejection to reach the event loop the way it
    // would in the service.
    await new Promise((resolve) => setTimeout(resolve, 100));
    poller.stop();

    expect(queryRaw.mock.calls.length).toBeGreaterThanOrEqual(2); // still scheduled
    expect(rejections).toHaveLength(0); // nothing escaped as an unhandled rejection
    expect(warnings.length).toBeGreaterThan(0); // and the failure was not silent
    expect(String(warnings[0]?.[0])).toMatch(/activities-reminders/);
  });
});
