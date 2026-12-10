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
 * FAILURE MODE: publishing is asynchronous and bounded. An audit publish
 * failure NEVER fails the customer's request (losing a write because the audit
 * pipeline is down is worse than a gap in the trail), but it is logged loudly
 * and counted, and `dropped`/`failed` are exposed for a health check so the gap
 * is visible rather than silent.
 */

import { Kafka, logLevel, type Producer } from 'kafkajs';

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
  publisher?: AuditPublisher;
  topic?: string;
  /** Bounded queue: memory must not grow without limit if Kafka is unreachable. */
  maxQueue?: number;
  logger?: AuditTrailLogger;
  enabled?: boolean;
  /** Start draining as soon as an event is queued (default true). */
  autoDrain?: boolean;
}

export interface AuditTrailStats {
  published: number;
  failed: number;
  dropped: number;
  queued: number;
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
  private readonly logger: AuditTrailLogger;
  private readonly autoDrain: boolean;
  private readonly queue: AuditTrailEvent[] = [];
  private drainPromise: Promise<void> | null = null;
  private lastErrorLogAt = 0;
  private published = 0;
  private failed = 0;
  private dropped = 0;

  constructor(options: AuditTrailOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.publisher = options.publisher ?? defaultPublisher;
    this.topic = options.topic ?? AUDIT_TOPIC;
    this.maxQueue = options.maxQueue ?? 5000;
    this.logger = options.logger ?? {};
    this.autoDrain = options.autoDrain ?? true;
  }

  /** Enqueue an event. Never throws, never blocks the caller. */
  record(event: AuditTrailEvent): void {
    if (!this.enabled) return;
    if (this.queue.length >= this.maxQueue) {
      this.dropped += 1;
      this.logError('audit trail queue full; dropping event', { action: event.action, dropped: this.dropped });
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

  private async runDrain(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, 100);
        for (const event of batch) {
          try {
            await this.publisher.publish(this.topic, event as unknown as Record<string, unknown>);
            this.published += 1;
          } catch (err) {
            this.failed += 1;
            this.logError('audit publish failed', {
              action: event.action,
              failed: this.failed,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    } finally {
      // nothing to release: drainPromise is cleared by the caller's finally
    }
  }

  stats(): AuditTrailStats {
    return { published: this.published, failed: this.failed, dropped: this.dropped, queued: this.queue.length };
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
