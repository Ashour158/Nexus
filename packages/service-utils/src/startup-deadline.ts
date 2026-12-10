/**
 * A deadline for a dependency a service cannot do without, and the permission to
 * serve anyway.
 *
 * The defect this exists for: outbox-relay called `producer.connect()` before it
 * listened. With no broker reachable that call throws, `restart: always` brings
 * the process back, and it throws again — a crash loop whose /health returns 503
 * on the kafka check, whose compose healthcheck therefore never passes, and which
 * makes `docker compose up -d --wait` fail. On a first deploy there is no previous
 * release to roll back to, so the deploy does not complete at all.
 *
 * The fix is a deadline, not an ordering. A service that cannot reach its broker
 * should still listen — so it can answer /health honestly, so a readiness probe
 * sees a live process rather than a dead one, and so the operator sees "broker
 * unreachable" instead of "no such container". The connect keeps retrying in the
 * background with backoff, and the caller learns about it through the handle.
 *
 * What this deliberately does not do: it does not swallow the failure. The first
 * failed attempt and every retry are logged at warn, and the handle reports
 * `pending` so a caller can put the broker's state on its health check instead of
 * reporting healthy. A permanently absent producer is a condition to surface, not
 * a condition to hide.
 */

export type StartupDeadlineState = 'connected' | 'pending' | 'stopped';

export interface StartupDeadlineLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

export interface ConnectWithDeadlineOptions {
  /** The connect attempt. Called once up front, then again on every retry. */
  connect: () => Promise<void>;
  /**
   * How long the first attempt may take before the caller is released to serve.
   * Default 5s. A `connect` that has not settled by then keeps running in the
   * background; it is not cancelled, and a late success is still reported.
   */
  deadlineMs?: number;
  /** First retry delay. Default 500ms. */
  retryInitialDelayMs?: number;
  /** Retry delay ceiling. Default 30s. */
  retryMaxDelayMs?: number;
  /** Backoff factor. Default 2. */
  retryFactor?: number;
  /** Name used in log lines, e.g. 'kafka producer'. */
  label?: string;
  log?: StartupDeadlineLogger;
  /** Test seams. Neither is required in production code. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface ConnectWithDeadlineHandle {
  readonly state: StartupDeadlineState;
  /** How many connect attempts have been made, including the first. */
  readonly attempts: number;
  /** Resolves when the dependency eventually connects, or on stop(). Never rejects. */
  whenConnected: () => Promise<void>;
  /** Stop retrying. Does not disconnect; the caller owns that. */
  stop: () => void;
}

const DEFAULT_DEADLINE_MS = 5_000;
const DEFAULT_RETRY_INITIAL_MS = 500;
const DEFAULT_RETRY_MAX_MS = 30_000;
const DEFAULT_RETRY_FACTOR = 2;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // A pending retry must not hold the process open on its own.
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as { unref: () => void }).unref();
    }
  });
}

/**
 * Attempt `connect` under a deadline. Returns a handle; never throws.
 *
 * The returned promise settles within roughly `deadlineMs` of the call. If the
 * dependency is not up by then, `state` is `pending` and retries continue in the
 * background.
 */
export async function connectWithDeadline(
  options: ConnectWithDeadlineOptions
): Promise<ConnectWithDeadlineHandle> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const initialDelayMs = options.retryInitialDelayMs ?? DEFAULT_RETRY_INITIAL_MS;
  const maxDelayMs = options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_MS;
  const factor = options.retryFactor ?? DEFAULT_RETRY_FACTOR;
  const label = options.label ?? 'dependency';
  const sleep = options.sleep ?? defaultSleep;

  // Held on an object rather than a bare `let` so TypeScript's control-flow
  // narrowing cannot decide, inside a closure, that the connected branch is
  // unreachable (TS2367). The state really does change from another async frame.
  const status: { value: StartupDeadlineState } = { value: 'pending' };
  let attempts = 0;
  let stopped = false;
  let resolveConnected: (() => void) | undefined;
  const connected = new Promise<void>((resolve) => {
    resolveConnected = resolve;
  });

  const settleConnected = (): void => {
    status.value = 'connected';
    options.log?.info({ dependency: label, attempts }, `${label} connected`);
    resolveConnected?.();
  };

  const attemptOnce = async (): Promise<{ ok: true } | { ok: false; err: unknown }> => {
    attempts += 1;
    try {
      await options.connect();
      return { ok: true };
    } catch (err) {
      return { ok: false, err };
    }
  };

  const retryLoop = async (firstDelayMs: number): Promise<void> => {
    let delay = firstDelayMs;
    // The cast is the point: the state changes from another async frame, and
    // TypeScript's flow analysis in this frame cannot see it. Narrowing here is
    // what produced TS2367, not the runtime behaviour.
    while (!stopped && (status.value as StartupDeadlineState) !== 'connected') {
      await sleep(delay);
      if (stopped || (status.value as StartupDeadlineState) === 'connected') return;
      const result = await attemptOnce();
      if (result.ok) {
        settleConnected();
        return;
      }
      options.log?.warn(
        { dependency: label, attempts, nextRetryMs: Math.min(delay * factor, maxDelayMs), err: result.err },
        `${label} still unreachable; retrying in the background`
      );
      delay = Math.min(delay * factor, maxDelayMs);
    }
  };

  const startedAt = (options.now ?? Date.now)();
  // The first attempt is not cancelled when the deadline wins: a connect that
  // settles late is still a success, and reporting `pending` after the broker
  // came up would be worse than the wait.
  const firstAttempt = attemptOnce();
  const first = await Promise.race([
    firstAttempt,
    sleep(deadlineMs).then(() => ({
      ok: false as const,
      err: new Error(`connect deadline ${deadlineMs}ms exceeded`),
    })),
  ]);

  if (first.ok) {
    settleConnected();
  } else {
    void firstAttempt.then((late) => {
      if (late.ok && (status.value as StartupDeadlineState) === 'pending') settleConnected();
    });
    const elapsedMs = (options.now ?? Date.now)() - startedAt;
    options.log?.warn(
      { dependency: label, deadlineMs, elapsedMs, err: first.err },
      `${label} is not reachable; serving anyway and retrying in the background`
    );
    void retryLoop(initialDelayMs);
  }

  return {
    get state() {
      return status.value;
    },
    get attempts() {
      return attempts;
    },
    whenConnected: () => connected,
    stop: () => {
      if ((status.value as StartupDeadlineState) !== 'connected') status.value = 'stopped';
      stopped = true;
      resolveConnected?.();
    },
  };
}
