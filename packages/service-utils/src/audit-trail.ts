/**
 * Audit trail for mutating HTTP requests.
 *
 * WHY THIS EXISTS
 * `@nexus/audit` could publish audit events and `audit-consumer` could store
 * them immutably, but almost nothing published: the Fastify `auditHook` was
 * never registered in any service, and the services that do write audit rows
 * (auth-service login/password paths, finance internal operations) each cover a
 * different subset. For a launch with live customer data that means "who
 * changed this deal, and when" has no answer.
 *
 * This module records every mutating request that reaches an authenticated (or
 * public auth) route and publishes it to `nexus.compliance.audit`, which
 * `audit-consumer` writes to its append-only AuditLog table. One hook in
 * `createService` therefore covers all ~35 services, including routes added
 * later, without touching a single route file.
 *
 * WHAT IS RECORDED
 *   who       actorId (JWT `sub`), actorType, tenantId (JWT claim, never a
 *             request header), roles
 *   what      method + Fastify ROUTE PATTERN (not the raw URL: path params are
 *             record ids and PII) and the resource id from `:id`
 *   outcome   status code and duration, so failures are auditable too
 *   where     ip, user agent, request id as correlationId
 *
 * NOT recorded: request or response bodies. Audit rows must not become a second
 * copy of customer PII; the record identity plus the change event stream is
 * enough to reconstruct intent.
 *
 * With a disk spool, the HTTP hook waits for an encrypted local write before
 * sending the response. Kafka remains asynchronous. If local storage fails,
 * count it and use the bounded legacy queue with optional Redis recovery.
 *
 * FAILURE MODE: publishing is asynchronous and bounded. An audit publish
 * failure NEVER fails the customer's request (losing a write because the audit
 * pipeline is down is worse than a gap in the trail), but it is logged and
 * counted: `nexus_audit_events_total{outcome}` on /metrics carries published /
 * failed / timed_out / dropped, and the `NexusAuditEventsLost` alert fires on
 * any of the last three. That metric is the only trace of the gap, because the
 * customer's request succeeded and the service still looks healthy.
 *
 * PAST `maxQueue` THE TRAIL IS LOSSY BY DESIGN. Once the queue holds maxQueue
 * events, every further mutating request's audit event is DROPPED: counted as
 * `outcome="dropped"`, logged at error, never retried and never backfilled into
 * the trail later. That is the deliberate trade, not an oversight - memory stays
 * bounded and the customer's write still succeeds, so a sustained broker outage
 * leaves a hole in the audit record instead of taking the service down. Past that
 * bound the only thing that limits the size of the hole is the outage itself.
 *
 * SHUTDOWN: `close()` flushes what is queued under the same per-publish
 * deadline. Without it a deploy, a crash-loop restart or `docker stop` discards
 * the queue silently - the same defect as a wedged drain, with a different
 * trigger, on a path that fires on every deploy. Events that arrive after the
 * flush starts cannot be published before the process exits; they are counted
 * as dropped and logged at error rather than vanishing.
 *
 * TESTED AT THE HTTP LAYER: `createService` takes an optional `auditPublisher`,
 * so a test drives the real `onResponse` hook with a stub that hangs and
 * asserts what this file cannot assert on its own - that a later event still
 * publishes, and that `close()` waits for the one in flight
 * (__tests__/audit-trail-http.test.ts). Every service leaves it undefined and
 * gets the shared Kafka producer below, so the field exists for tests only.
 */

import { Kafka, logLevel, type Producer } from 'kafkajs';
import { Counter } from 'prom-client';
import type { AuditRecovery } from './audit-recovery.js';

/**
 * Prometheus counters for the trail, so a gap is visible to an operator instead
 * of only to whoever reads the log. Registered in the default registry, which
 * `/metrics` serves (see health.ts).
 */
export const auditEventsTotal = new Counter({
  name: 'nexus_audit_events_total',
  help: 'Audit trail events by outcome',
  labelNames: ['outcome'],
});

/** Matches `AUDIT_TOPIC` in @nexus/audit and `TOPICS.AUDIT` in @nexus/kafka. */
export const AUDIT_TOPIC = 'nexus.compliance.audit';

export type AuditActorType = 'user' | 'service' | 'system' | 'anonymous';

/** Structurally identical to `AuditEvent` in @nexus/audit (which audit-consumer persists). */
export interface AuditTrailEvent {
  id: string;
  timestamp: string;
  action: string;
  resource: string;
  resourceId?: string;
  actorId: string;
  actorType: AuditActorType;
  tenantId: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
  correlationId?: string;
}

export interface AuditPublisher {
  publish(topic: string, event: Record<string, unknown>): Promise<void>;
}

export interface AuditTrailLogger {
  info?: (obj: unknown, msg?: string) => void;
  warn?: (obj: unknown, msg?: string) => void;
  error?: (obj: unknown, msg?: string) => void;
}

export interface AuditTrailOptions {
  spool?: AuditRecovery;
  recovery?: AuditRecovery;
  publisher?: AuditPublisher;
  topic?: string;
  /** Bounded queue: memory must not grow without limit if Kafka is unreachable. */
  maxQueue?: number;
  /**
   * Deadline for a single publish. Without one, a publish that never settles
   * wedges the drain for the life of the process: drainPromise never clears, so
   * no further event is ever published, the queue fills, and every later event
   * is dropped. A deadline turns that into one failed event and a drain that
   * keeps moving.
   */
  publishTimeoutMs?: number;
  logger?: AuditTrailLogger;
  enabled?: boolean;
  /** Start draining as soon as an event is queued (default true). */
  autoDrain?: boolean;
}

export interface AuditTrailStats {
  published: number;
  failed: number;
  timedOut: number;
  dropped: number;
  queued: number;
}

/** Default publish deadline, overridable with AUDIT_PUBLISH_TIMEOUT_MS. */
export const DEFAULT_PUBLISH_TIMEOUT_MS = 5000;

export function resolvePublishTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.AUDIT_PUBLISH_TIMEOUT_MS;
  const parsed = raw === undefined ? NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_PUBLISH_TIMEOUT_MS;
  return Math.floor(parsed);
}

let sharedProducer: Producer | null = null;
let sharedProducerPending: Promise<Producer> | null = null;

/**
 * Lazily create ONE producer per process for audit publishing, reusing the same
 * broker env contract as @nexus/kafka so there is no second source of truth.
 */
async function getSharedProducer(): Promise<Producer> {
  if (sharedProducer) return sharedProducer;
  if (!sharedProducerPending) {
    sharedProducerPending = (async () => {
      const kafka = new Kafka({
        clientId: `${process.env.KAFKA_CLIENT_ID ?? 'nexus-service'}-audit`,
        brokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
        ssl: process.env.KAFKA_SSL === 'true' ? {} : false,
        sasl: process.env.KAFKA_SASL_USERNAME
          ? {
              mechanism: 'plain' as const,
              username: process.env.KAFKA_SASL_USERNAME,
              password: process.env.KAFKA_SASL_PASSWORD ?? '',
            }
          : undefined,
        logLevel: logLevel.WARN,
        retry: { initialRetryTime: 200, retries: 3 },
      });
      const producer = kafka.producer({ allowAutoTopicCreation: false });
      await producer.connect();
      sharedProducer = producer;
      return producer;
    })().catch((err) => {
      sharedProducerPending = null;
      throw err;
    });
  }
  return sharedProducerPending;
}

const defaultPublisher: AuditPublisher = {
  async publish(topic, event) {
    const producer = await getSharedProducer();
    await producer.send({
      topic,
      messages: [
        {
          key: String(event.tenantId ?? 'system'),
          value: JSON.stringify(event),
          headers: {
            'x-tenant-id': String(event.tenantId ?? 'system'),
            'x-actor-id': String(event.actorId ?? 'system'),
            'x-action': String(event.action ?? 'unknown'),
          },
        },
      ],
    });
  },
};

export class AuditTrail {
  readonly enabled: boolean;
  private readonly publisher: AuditPublisher;
  private readonly topic: string;
  private readonly maxQueue: number;
  private readonly publishTimeoutMs: number;
  private readonly logger: AuditTrailLogger;
  private readonly autoDrain: boolean;
  private readonly recovery?: AuditRecovery;
  private readonly spool?: AuditRecovery;
  private diskReplay?: Promise<void>;
  private diskRetryAfter = 0;
  private replayTimer?: ReturnType<typeof setInterval>;
  private replaying?: Promise<void>;
  private retryAfter = 0;
  private readonly queue: AuditTrailEvent[] = [];
  private drainPromise: Promise<void> | null = null;
  private closing = false;
  private closingPromise: Promise<void> | null = null;
  private lastErrorLogAt = 0;
  private published = 0;
  private failed = 0;
  private timedOut = 0;
  private dropped = 0;

  constructor(options: AuditTrailOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.publisher = options.publisher ?? defaultPublisher;
    this.topic = options.topic ?? AUDIT_TOPIC;
    this.maxQueue = options.maxQueue ?? 5000;
    this.publishTimeoutMs = options.publishTimeoutMs ?? resolvePublishTimeoutMs();
    this.logger = options.logger ?? {};
    this.autoDrain = options.autoDrain ?? true;
    this.recovery = options.recovery;
    this.spool = options.spool;
    if (this.enabled && (this.recovery || this.spool) && this.autoDrain) {
      this.replayTimer = setInterval(() => { void this.replay(); }, 5000);
      this.replayTimer.unref?.();
      if (this.spool) void this.replayDisk();
    }
  }

  async replay(): Promise<void> {
    // A wedged Redis connection cannot block disk replay.
    await Promise.all([this.replayDisk(), this.replayRedis()]);
  }

  private replayDisk(): Promise<void> {
    if (this.diskReplay) return this.diskReplay;
    if (!this.spool || this.closing || Date.now() < this.diskRetryAfter) return Promise.resolve();
    this.diskReplay = this.replayBatch(this.spool).catch(() => {
      auditEventsTotal.inc({ outcome: 'spool_replay_error' });
      this.logError('Audit disk spool claim, decryption or acknowledgement failed', {});
    }).finally(() => { this.diskReplay = undefined; });
    return this.diskReplay;
  }

  private replayRedis(): Promise<void> {
    if (this.replaying) return this.replaying;
    if (!this.recovery || this.closing || Date.now() < this.retryAfter) return Promise.resolve();
    this.replaying = this.replayBatch(this.recovery).catch(() => {
      auditEventsTotal.inc({ outcome: 'replay_error' });
      this.logError('Audit recovery store unavailable or entry unreadable', {});
    }).finally(() => { this.replaying = undefined; });
    return this.replaying;
  }

  private async replayBatch(store: AuditRecovery): Promise<void> {
    for (let i = 0; i < 100 && !this.closing; i++) {
      const item = await store.claim(this.publishTimeoutMs + 15000);
      if (!item) return;
      if (await this.publishWithDeadline(item.event) !== 'published') {
        if (store === this.spool) this.diskRetryAfter = Date.now() + 5000;
        else this.retryAfter = Date.now() + 5000;
        auditEventsTotal.inc({ outcome: 'replay_delayed' });
        return;
      }
      await item.acknowledge();
      this.published++;
      auditEventsTotal.inc({ outcome: store === this.spool ? 'spool_published' : 'recovered' });
    }
  }

  private async defer(event: AuditTrailEvent): Promise<boolean> {
    if (!this.recovery) return false;
    try {
      await this.recovery.save(event);
      auditEventsTotal.inc({ outcome: 'deferred' });
      return true;
    } catch {
      this.retryAfter = 0;
      this.logError('Audit recovery enqueue failed', { eventId: event.id });
      return false;
    }
  }

  /** Await local durability when configured. Never wait on the broker here. */
  async record(event: AuditTrailEvent): Promise<void> {
    if (!this.enabled) return;
    if (this.spool && !this.closing) {
      try {
        await this.spool.save(event);
        auditEventsTotal.inc({ outcome: 'spooled' });
        if (this.autoDrain) void this.replayDisk();
        return;
      } catch {
        auditEventsTotal.inc({ outcome: 'spool_write_error' });
        this.logError('Audit disk spool unavailable, using fallback queue', { eventId: event.id });
      }
    }
    if (this.closing) {
      // A shutdown flush is in progress or done: this event cannot reach the
      // broker before the process exits, so it is a counted, logged loss rather
      // than a silent one.
      this.dropped += 1;
      auditEventsTotal.inc({ outcome: 'dropped' });
      this.logError('audit trail closed; dropping event', {
        action: event.action,
        dropped: this.dropped,
      });
      return;
    }
    if (this.queue.length >= this.maxQueue) {
      this.dropped += 1;
      auditEventsTotal.inc({ outcome: 'dropped' });
      this.logError('audit trail queue full; dropping event', {
        action: event.action,
        dropped: this.dropped,
        queued: this.queue.length,
      });
      return;
    }
    this.queue.push(event);
    if (this.autoDrain) void this.drain();
  }

  /**
   * Publish everything queued. Exposed for tests and graceful shutdown.
   *
   * Returns the in-flight drain when one is already running, so `await
   * drain()` is a real completion signal rather than a no-op (the fire-and-forget
   * drain started by `record()` would otherwise make this return immediately).
   */
  async drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    if (this.queue.length === 0) return;
    this.drainPromise = this.runDrain().finally(() => {
      this.drainPromise = null;
    });
    return this.drainPromise;
  }

  /**
   * Flush the queue and stop accepting new events.
   *
   * Registered on the service's `onClose` hook (see
   * `registerAuditTrailShutdown`). Fastify awaits `onClose` hooks inside
   * `close()`, and `startService` only reaches `process.exit(0)` after that
   * resolves, so the flush is bounded by the per-publish deadline and not by
   * the process exiting underneath it. The test suite pins that ordering: a
   * fire-and-forget hook would leave the events queued and the counters at zero
   * while the trail lost them.
   *
   * Events that arrive once the flush has started are counted as dropped and
   * logged, because nothing can publish them before the process exits.
   */
  async close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closing = true;
    clearInterval(this.replayTimer);
    this.closingPromise = this.flushOnClose();
    return this.closingPromise;
  }

  /** One shutdown flush: drain under the per-publish deadline, then account for the rest. */
  private async flushOnClose(): Promise<void> {
    const publishedBefore = this.published;
    const failedBefore = this.failed;
    await Promise.all([this.drain(), this.replaying, this.diskReplay]);

    // A `record()` that landed between the drain's last queue check and the
    // drain promise clearing is still in the queue and can no longer be
    // published, so it is a drop like any other.
    const leftover = this.queue.length;
    if (leftover > 0) {
      this.queue.length = 0;
      this.dropped += leftover;
      auditEventsTotal.inc({ outcome: 'dropped' }, leftover);
    }

    const flushed = this.published - publishedBefore;
    const lost = this.failed - failedBefore + leftover;
    if (lost > 0) {
      // Deliberately not rate-limited: this is the last thing the process says
      // about the trail, and a shutdown that lost audit events has to say so
      // every time rather than fall inside the 30s log window.
      this.logger.error?.(
        { published: flushed, lost, dropped: this.dropped, timedOut: this.timedOut },
        'audit trail shutdown flush: queued events could not be published'
      );
    }
  }

  private async runDrain(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, 100);
        for (const event of batch) {
          // Avoid waiting for a broker deadline for every queued mutation.
          if (Date.now() < this.retryAfter && await this.defer(event)) continue;
          const outcome = await this.publishWithDeadline(event);
          if (outcome !== 'published' && this.recovery) {
            this.retryAfter = Date.now() + 5000;
            if (await this.defer(event)) continue;
          }
          if (outcome === 'published') {
            this.published += 1;
            auditEventsTotal.inc({ outcome: 'published' });
          } else if (outcome === 'timed_out') {
            this.timedOut += 1;
            this.failed += 1;
            auditEventsTotal.inc({ outcome: 'timed_out' });
            this.logError('audit publish timed out; event lost', {
              action: event.action,
              timedOut: this.timedOut,
              timeoutMs: this.publishTimeoutMs,
            });
          } else {
            this.failed += 1;
            auditEventsTotal.inc({ outcome: 'failed' });
          }
        }
      }
    } finally {
      // nothing to release: drainPromise is cleared by the caller's finally
    }
  }

  /**
   * Publish one event with a deadline, so a publish that never settles cannot
   * wedge the drain. Returns what happened instead of throwing: an audit gap
   * must never fail a customer's request, but it must be counted.
   */
  private async publishWithDeadline(
    event: AuditTrailEvent
  ): Promise<'published' | 'failed' | 'timed_out'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), this.publishTimeoutMs);
      // Never hold the process open for an audit deadline.
      timer.unref?.();
    });
    try {
      const attempt = Promise.resolve()
        .then(() => this.publisher.publish(this.topic, event as unknown as Record<string, unknown>))
        .then<'published'>(() => 'published')
        .catch((err: unknown) => {
          this.logError('audit publish failed', {
            action: event.action,
            failed: this.failed + 1,
            error: err instanceof Error ? err.message : String(err),
          });
          return 'failed' as const;
        });
      return await Promise.race([attempt, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  stats(): AuditTrailStats {
    return {
      published: this.published,
      failed: this.failed,
      timedOut: this.timedOut,
      dropped: this.dropped,
      queued: this.queue.length,
    };
  }

  /** Rate-limit error logging so a Kafka outage cannot flood the log. */
  private logError(message: string, detail: Record<string, unknown>): void {
    const now = Date.now();
    if (now - this.lastErrorLogAt < 30_000) return;
    this.lastErrorLogAt = now;
    this.logger.error?.({ ...detail }, message);
  }
}

export function createAuditTrail(options: AuditTrailOptions = {}): AuditTrail {
  return new AuditTrail(options);
}

/**
 * The slice of a Fastify instance this needs, so this module stays free of
 * fastify types (it is imported by services that never touch Fastify directly).
 */
export interface CloseHookHost {
  addHook(name: 'onClose', handler: () => Promise<void>): unknown;
}

/**
 * Register the shutdown flush on a Fastify instance.
 *
 * A queue that is discarded at shutdown is the same defect as a wedged drain -
 * the trail loses events with no count and no log - and this one fires on every
 * deploy and every container restart. `createService` calls this once, next to
 * the trail it creates.
 */
export function registerAuditTrailShutdown(
  app: CloseHookHost,
  trail: Pick<AuditTrail, 'close'>
): void {
  app.addHook('onClose', async () => {
    await trail.close();
  });
}

/** Audit publishing is on unless explicitly disabled. */
export function isAuditTrailEnabled(): boolean {
  return !/^(off|0|false|disabled)$/i.test(process.env.AUDIT_TRAIL ?? '');
}

const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isMutatingMethod(method: string): boolean {
  return MUTATING_METHODS.has(method.toUpperCase());
}

/**
 * Resource label for an audit row: the first path segment after `/api/v1`.
 * Falls back to the first segment for non-versioned routes.
 */
export function auditResourceForPath(rawPath: string): string {
  const segments = (rawPath.split('?')[0] ?? '').split('/').filter((segment) => segment.length > 0);
  if (segments[0] === 'api') segments.shift();
  if (segments[0] && /^v\d+$/.test(segments[0] as string)) segments.shift();
  return segments[0] ?? 'unknown';
}
