/**
 * An unavailable Redis must FAIL the brute-force check, not wedge the login.
 *
 * WHY THIS EXISTS. The throttle awaits redis.get() inside a try/catch that is
 * meant to fail open. ioredis queues a command while the connection is down and
 * retries it, so without a bound the promise never rejects, the catch never runs
 * and the login handler - which awaits getLoginLock before doing anything else -
 * never answers. That is a dead first step of the launch smoke path, presenting
 * as a hung request rather than a failed dependency. Measured before the fix: the
 * login harness with the real client and no Redis was killed at 45s with zero
 * results.
 *
 * HOW IT PROVES IT. REDIS_URL points at a port nothing listens on, the real
 * client is used (no mock), and each call has to resolve. If the bounds in
 * login-throttle.ts are removed, these tests stop resolving and the file times
 * out - which is exactly the production failure.
 */

import { describe, expect, it, vi } from 'vitest';

// Before the module loads: login-throttle.ts creates its client at import time.
vi.hoisted(() => {
  process.env.REDIS_URL = 'redis://127.0.0.1:6390';
});

import { clearLoginFailures, getLoginLock, recordLoginFailure } from '../lib/login-throttle.js';

describe('login throttle with Redis unavailable', () => {
  it('answers the lock check instead of hanging', async () => {
    const started = Date.now();
    await expect(getLoginLock('someone@example.com')).resolves.toEqual({
      locked: false,
      retryAfterSec: 0,
    });
    // Generous bound: the point is that it resolves at all. Before the fix this
    // never returned, so any number here is a different universe from a hang.
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20000);

  it('answers the failure record and the clear, so login can proceed', async () => {
    await expect(recordLoginFailure('someone@example.com')).resolves.toBeUndefined();
    await expect(clearLoginFailures('someone@example.com')).resolves.toBeUndefined();
  }, 20000);
});
