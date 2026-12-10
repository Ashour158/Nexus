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
  /** Subscribe and run. Called once, after the connect succeeds. */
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
  const broker = await connectWithDeadline({
    connect: options.connect,
    deadlineMs: options.deadlineMs ?? Number(process.env.KAFKA_CONNECT_DEADLINE_MS ?? 5_000),
    retryInitialDelayMs:
      options.retryInitialDelayMs ?? Number(process.env.KAFKA_CONNECT_RETRY_INITIAL_MS ?? 500),
    retryMaxDelayMs:
      options.retryMaxDelayMs ?? Number(process.env.KAFKA_CONNECT_RETRY_MAX_MS ?? 30_000),
    label: 'kafka consumer',
    log: options.log,
    sleep: options.sleep,
  });

  let subscribed = false;
  let subscribeError: unknown;

  void broker.whenConnected().then(async () => {
    // stop() releases whenConnected as well, so a shutdown must not be read as
    // a broker arriving and must not start a consumer that is being closed.
    if (broker.state !== 'connected') return;
    try {
      await options.subscribeAndRun();
      subscribed = true;
    } catch (err) {
      subscribeError = err;
      options.log?.warn({ err }, 'audit-consumer connected but could not subscribe');
    }
  });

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
