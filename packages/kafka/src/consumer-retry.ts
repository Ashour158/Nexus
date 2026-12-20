export interface RetryableConsumer {
  disconnect(): Promise<void>;
}

export interface ConsumerRetryLogger {
  info?: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error?: (obj: unknown, msg?: string) => void;
}

export interface StartConsumerWithRetryOptions<T extends RetryableConsumer> {
  /** Human-readable consumer name for structured logs. */
  name: string;
  /** Async starter that subscribes and begins consuming. */
  start: () => Promise<T>;
  /** Logger (Fastify/Pino compatible). */
  log: ConsumerRetryLogger;
  /** Maximum total startup attempts before giving up (default: retry until stopped). */
  maxAttempts?: number;
  /** Base backoff delay in ms (default: 3_000). */
  initialDelayMs?: number;
  /** Maximum backoff delay in ms (default: 30_000). */
  maxDelayMs?: number;
}

export interface ManagedConsumerHandle<T extends RetryableConsumer> {
  /** Returns the connected consumer once started, or null while retrying / stopped. */
  getConsumer(): T | null;
  /** Cancels any pending retry timer and disconnects the live consumer if running. */
  stop(): Promise<void>;
}

/**
 * Starts a Kafka consumer with bounded exponential-backoff retry so transient
 * cold-start broker / topic-partition leader races recover automatically instead
 * of permanently degrading a service into HTTP-only mode.
 *
 * Resolves as soon as the first attempt finishes (either connected or scheduled
 * for retry) so HTTP server boot and health checks are never blocked.
 */
export async function startConsumerWithRetry<T extends RetryableConsumer>(
  options: StartConsumerWithRetryOptions<T>
): Promise<ManagedConsumerHandle<T>> {
  const {
    name,
    start,
    log,
    maxAttempts = Infinity,
    initialDelayMs = 3_000,
    maxDelayMs = 30_000,
  } = options;

  let consumer: T | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const attemptStart = async (attempt: number): Promise<void> => {
    if (stopped) return;
    try {
      const started = await start();
      if (stopped) {
        await started.disconnect().catch(() => {});
        return;
      }
      consumer = started;
      log.info?.({ consumer: name, attempt }, `${name} started`);
    } catch (err) {
      if (stopped) return;
      if (attempt >= maxAttempts) {
        const logFn = log.error ?? log.warn;
        logFn.call(
          log,
          { err, consumer: name, attempt, maxAttempts },
          `${name} failed to start after max retries; continuing without consumer`
        );
        return;
      }
      const delayMs = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt - 1));
      log.warn(
        { err, consumer: name, attempt, nextRetryMs: delayMs },
        `${name} failed to start; retrying`
      );
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void attemptStart(attempt + 1);
      }, delayMs);
      retryTimer.unref?.();
    }
  };

  await attemptStart(1);

  return {
    getConsumer: () => consumer,
    stop: async () => {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (consumer) {
        const current = consumer;
        consumer = null;
        try {
          await current.disconnect();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
