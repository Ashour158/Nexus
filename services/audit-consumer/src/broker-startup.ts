/**
 * Wiring the audit consumer's broker behind a deadline, kept out of index.ts so
 * the boot behaviour can be tested without a broker and without an HTTP server.
 *
 * The defect this exists for: `index.ts` awaited `auditConsumer.start()` before
 * `startService()`, and `start()` connects the consumer. With no broker
 * reachable that threw before the service listened, `restart: always` restarted
 * it, and it threw again - a crash loop whose /health never answers. It was the
 * last crash-loop site in the production profile.
 *
 * Two halves, and the second is the one that is easy to get wrong:
 *   1. the caller is released within a bounded time even with no broker, so the
 *      service listens and can report the broker's real state;
 *   2. the subscription is registered once the broker does appear, rather than
 *      being lost because it was attempted before the connect succeeded.
 */
import {
  connectWithDeadline,
  type ConnectWithDeadlineHandle,
  type StartupDeadlineLogger,
} from '@nexus/service-utils';

export interface ConsumerStartupOptions {
  /** The broker connect, called once up front and again on every retry. */
  connect: () => Promise<void>;
  /** Subscribe and run after connect. Failures retry serially until success or stop. */
  subscribeAndRun: () => Promise<void>;
  log?: StartupDeadlineLogger;
  deadlineMs?: number;
  retryInitialDelayMs?: number;
  retryMaxDelayMs?: number;
  /** Test seam, forwarded to connectWithDeadline. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ConsumerHealthEntry {
  name: string;
  ok: boolean;
  message?: string;
}

export interface ConsumerStartup {
  broker: ConnectWithDeadlineHandle;
  /** Whether subscribe-and-run has completed. */
  isSubscribed: () => boolean;
  /** Health entry for the kafka check: ok only when connected AND subscribed. */
  health: () => ConsumerHealthEntry;
}

export async function startConsumerUnderDeadline(
  options: ConsumerStartupOptions
): Promise<ConsumerStartup> {
  const retryInitialDelayMs = options.retryInitialDelayMs ?? Number(process.env.KAFKA_CONNECT_RETRY_INITIAL_MS ?? 500);
  const retryMaxDelayMs = options.retryMaxDelayMs ?? Number(process.env.KAFKA_CONNECT_RETRY_MAX_MS ?? 30_000);
  const connection = await connectWithDeadline({
    connect: options.connect,
    deadlineMs: options.deadlineMs ?? Number(process.env.KAFKA_CONNECT_DEADLINE_MS ?? 5_000),
    retryInitialDelayMs,
    retryMaxDelayMs,
    label: 'kafka consumer',
    log: options.log,
    sleep: options.sleep,
  });

  let subscribed = false;
  let subscribeError: unknown;

  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const cap = Number.isFinite(retryMaxDelayMs) && retryMaxDelayMs > 0 ? retryMaxDelayMs : 30_000;
  let delay = Math.min(cap, Number.isFinite(retryInitialDelayMs) && retryInitialDelayMs > 0 ? retryInitialDelayMs : 500);
  // The shared connect handle deliberately stays connected after stop() once
  // connected. The subscription owns a separate lifecycle and retry timer.
  const broker: ConnectWithDeadlineHandle = {
    get state() { return stopped ? 'stopped' : connection.state; },
    get attempts() { return connection.attempts; },
    whenConnected: () => connection.whenConnected(),
    stop: () => {
      stopped = true;
      subscribed = false;
      clearTimeout(retry);
      connection.stop();
    },
  };

  // A broker may accept the connection while topic leaders are still being
  // elected. Retry only the subscription, never overlap or start a second run.
  const subscribe = async (): Promise<void> => {
    if (broker.state !== 'connected' || subscribed) return;
    try {
      await options.subscribeAndRun();
      if (stopped) return;
      subscribed = true;
      if (subscribeError) options.log?.info({}, 'audit-consumer subscription recovered');
    } catch (err) {
      if (stopped) return;
      subscribeError = err;
      options.log?.warn({ err, nextRetryMs: delay }, 'audit-consumer subscription failed; retrying');
      retry = setTimeout(() => { void subscribe(); }, delay);
      retry.unref();
      delay = Math.min(cap, delay * 2);
    }
  };
  void broker.whenConnected().then(subscribe);

  return {
    broker,
    isSubscribed: () => subscribed,
    health: () => {
      if (broker.state === 'connected' && subscribed) {
        return { name: 'kafka-consumer', ok: true };
      }
      if (broker.state === 'stopped') {
        return { name: 'kafka-consumer', ok: false, message: 'kafka consumer stopped' };
      }
      if (broker.state === 'connected' && !subscribed) {
        return {
          name: 'kafka-consumer',
          ok: false,
          message: subscribeError
            ? `kafka connected but subscribe failed: ${String(
                (subscribeError as Error)?.message ?? subscribeError
              )}`
            : 'kafka connected, subscribing',
        };
      }
      return {
        name: 'kafka-consumer',
        ok: false,
        message: `kafka unreachable after ${broker.attempts} attempt(s); retrying in the background`,
      };
    },
  };
}
