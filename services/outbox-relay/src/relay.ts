import type { FastifyBaseLogger } from 'fastify';
import {
  PrismaClient,
  type Prisma,
} from '../../../node_modules/.prisma/outbox-relay-client/index.js';
import type { Producer } from 'kafkajs';
import type { EffectProbeRegistry } from '@nexus/service-utils';
import { crmBatch, crmDispatchIndexes } from './crm-dispatch.js';

export interface OutboxMessage {
  id: string;
  topic: string;
  payload: unknown;
  headers: unknown;
  aggregateId: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
  error: string | null;
}

export interface ServiceConnection {
  name: string;
  prisma: PrismaClient;
}

export interface RelayOptions {
  producer: Producer;
  services: ServiceConnection[];
  log: FastifyBaseLogger;
  pollIntervalMs: number;
  batchSize: number;
  maxRetries: number;
  dlqEnabled: boolean;
  effectProbes?: EffectProbeRegistry;
  /**
   * Set when the caller owns the connect (see connectWithDeadline in
   * service-utils). Without it, start() calls producer.connect() itself and a
   * broker that is not up throws before the service ever listens.
   */
  skipProducerConnect?: boolean;
  /**
   * Whether the broker is currently connected. When this returns false, a failed
   * publish is left PENDING rather than marked FAILED: an absent broker is a
   * condition that retries, not a message that is permanently bad. Marking it
   * FAILED is what turns a broker outage into a DLQ full of good events.
   */
  isBrokerReady?: () => boolean;
}

/**
 * True for Postgres "relation does not exist" (SQLSTATE 42P01). Prisma surfaces
 * the code on the error itself in some versions and under `meta.code` in others,
 * so both are checked.
 */
function isMissingTableError(err: unknown): boolean {
  const errWithCode = err as { code?: unknown; meta?: { code?: unknown } } | null;
  return errWithCode?.code === '42P01' || errWithCode?.meta?.code === '42P01';
}

// Kafka may time out after committing the record while the producer still
// reports connected. Only the versioned reminder projection can safely absorb
// both outcomes here. Never treat a generic email or push as reminder state.
function retryActivitySchedule(
  message: OutboxMessage & { dispatchTenant?: string },
  headers: Record<string, unknown>,
  error: Error,
): boolean {
  if (message.topic !== 'nexus.platform.notifications' ||
      headers.source !== 'crm-service' || headers.eventType !== 'notification.requested' ||
      typeof headers.tenantId !== 'string' || !headers.tenantId ||
      (message.dispatchTenant !== undefined && message.dispatchTenant !== headers.tenantId)) return false;
  const payload = message.payload as Record<string, unknown> | null;
  if (payload?.channel !== 'reminder' || payload.source !== 'Activity' ||
      !message.aggregateId || payload.sourceId !== message.aggregateId ||
      typeof payload.version !== 'string' || !/^[1-9]\d{0,18}$/.test(payload.version) ||
      BigInt(payload.version) > 9223372036854775807n ||
      !['TASK_DUE', 'MEETING_UPCOMING', 'FOLLOWUP_OVERDUE'].includes(String(payload.reminderKey))) return false;
  return error.name === 'KafkaJSRequestTimeoutError' ||
    (error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ||
    /\b(?:connection|request) (?:timeout|timed out)\b/i.test(error.message);
}

export class OutboxRelay {
  private producer: Producer;
  private services: ServiceConnection[];
  private log: FastifyBaseLogger;
  private pollIntervalMs: number;
  private batchSize: number;
  private maxRetries: number;
  private dlqEnabled: boolean;
  private effectProbes?: EffectProbeRegistry;
  private skipProducerConnect: boolean;
  private isBrokerReady?: () => boolean;
  private intervals: NodeJS.Timeout[] = [];
  private running = false;
  private inFlight = new Map<string, Promise<void>>();
  private crmCursor = '';
  private crmFair = false;
  private crmSplit = false;
  private crmPreferProjection = false;
  private crmNextCheck = 0;
  /**
   * Services whose outbox table does not exist. Postgres says so with 42P01
   * (undefined_table), which retrying cannot fix - a database without an
   * `OutboxMessage` table will never produce one. Such a service is disabled for
   * the life of the process with a single warning, instead of an error every
   * poll interval.
   */
  private disabled = new Set<string>();

  constructor(opts: RelayOptions) {
    this.producer = opts.producer;
    this.services = opts.services;
    this.log = opts.log;
    this.pollIntervalMs = opts.pollIntervalMs;
    this.batchSize = opts.batchSize;
    this.maxRetries = opts.maxRetries;
    this.dlqEnabled = opts.dlqEnabled;
    this.effectProbes = opts.effectProbes;
    this.skipProducerConnect = opts.skipProducerConnect ?? false;
    this.isBrokerReady = opts.isBrokerReady;
    for (const service of this.services) this.effectProbes?.registerEngine(service.name);
  }

  async start(): Promise<void> {
    this.running = true;
    // A connect that throws here is the crash loop: restart: always brings the
    // process back, it throws again, and the service never serves. The caller
    // that passes skipProducerConnect owns the connect and its deadline.
    if (!this.skipProducerConnect) await this.producer.connect();

    for (const svc of this.services) {
      this.pollService(svc).catch((err) => {
        this.log.error({ err, service: svc.name }, 'Initial poll failed');
      });

      const interval = setInterval(() => {
        if (!this.running) return;
        this.pollService(svc).catch((err) => {
          this.log.error({ err, service: svc.name }, 'Poll interval failed');
        });
      }, this.pollIntervalMs);

      this.intervals.push(interval);
    }

    this.log.info('OutboxRelay started');
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const interval of this.intervals) {
      clearInterval(interval);
    }
    this.intervals = [];
    await Promise.allSettled(this.inFlight.values());
    await this.producer.disconnect();
    await Promise.all(this.services.map((s) => s.prisma.$disconnect()));
    this.log.info('OutboxRelay stopped');
  }

  getServiceConnections(): ServiceConnection[] {
    return this.services;
  }

  private pollService(svc: ServiceConnection): Promise<void> {
    const active = this.inFlight.get(svc.name);
    if (active) return active;
    const task = this.runPoll(svc).finally(() => this.inFlight.delete(svc.name));
    this.inFlight.set(svc.name, task);
    return task;
  }

  private async runPoll(svc: ServiceConnection): Promise<void> {
    // Keep the ordinary idle interval on all stores. With a full, successfully
    // committed CRM batch, check for newly arrived work before sleeping again.
    // Reuse the same in-flight guard and yield between batches for shutdown.
    do {
      const full = await this.drain(svc);
      if (!full || !this.running || svc.name !== 'crm' || !this.crmSplit) return;
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    } while (this.running);
  }

  private async drain(svc: ServiceConnection): Promise<boolean | undefined> {
    if (this.disabled.has(svc.name)) return;
    const batchStart = Date.now();
    // Only one sender can change a row from its observed version. A crashed
    // process loses its lease after five minutes. Delivery remains at-least-once:
    // consumers deduplicate using the stable eventId after ambiguous broker acks.
    const eligible = { OR: [
      { status: 'PENDING' },
      { status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - 300_000) } },
    ] };
    let messages: (OutboxMessage & { dispatchTenant?: string; dispatchProjection?: boolean })[] = [];
    let lastErr: unknown;

    // Retry DB fetch with exponential backoff
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (svc.name === 'crm' && Date.now() >= this.crmNextCheck) {
          const indexes = await crmDispatchIndexes(svc.prisma);
          this.crmFair = indexes.ready;
          this.crmSplit = indexes.split;
          if (this.crmFair && !this.crmSplit) {
            this.log.warn({ service: svc.name }, 'CRM reminder dispatch indexes unavailable, retaining tenant FIFO');
          }
          this.crmNextCheck = Date.now() + 60_000;
          if (!this.crmFair) {
            this.log.warn({ service: svc.name }, 'CRM tenant dispatch index unavailable, retaining FIFO');
          }
        }
        if (svc.name === 'crm' && this.crmFair) {
          const batch = await crmBatch(svc.prisma, this.crmCursor, this.batchSize,
            this.crmSplit, this.crmPreferProjection);
          this.crmPreferProjection = batch.preferProjection;
          this.crmCursor = batch.cursor;
          messages = batch.rows;
        } else {
          messages = (await svc.prisma.outboxMessage.findMany({
            where: eligible,
            orderBy: { createdAt: 'asc' },
            take: this.batchSize,
          })) as OutboxMessage[];
        }
        lastErr = undefined;
        break;
      } catch (err) {
        if (isMissingTableError(err)) {
          this.disabled.add(svc.name);
          this.log.warn(
            { service: svc.name },
            'Outbox relay disabled for this service: its database has no "OutboxMessage" table (42P01). ' +
              'Remove its *_DATABASE_URL from the relay configuration if the service is decommissioned.'
          );
          return;
        }
        lastErr = err;
        const delay = 500 * 2 ** attempt;
        this.log.warn(
          { err, service: svc.name, attempt: attempt + 1, delayMs: delay },
          'DB connection failure polling outbox, retrying'
        );
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }

    if (messages.length === 0) {
      if (lastErr) {
        this.effectProbes?.recordIntervalFailure(svc.name, lastErr);
        this.log.warn(
          { err: lastErr, service: svc.name },
          'Giving up on outbox poll after retries'
        );
      }
      else this.effectProbes?.recordInterval(svc.name, 0, 0);
      return;
    }

    this.log.info(
      { service: svc.name, count: messages.length },
      'Polled outbox messages'
    );

    // Batch only complete, independent projection lanes. Never pull a later
    // projection ahead of an existing lease, retry, or same-aggregate edit.
    // The SQL selection already fences predecessors outside this page.
    const grouped = new Set<OutboxMessage>();
    if (svc.name === 'crm' && this.crmSplit && messages.length > 1 && messages.length <= 100) {
      const singleOnly = new Set<string>();
      const seen = new Map<string, boolean>();
      for (const row of messages) {
        const tenant = row.dispatchTenant;
        if (tenant === undefined) continue;
        if (row.aggregateId) {
          const key = JSON.stringify([tenant, row.aggregateId]);
          if (seen.has(key) && (seen.get(key) || row.dispatchProjection)) singleOnly.add(tenant);
          seen.set(key, !!row.dispatchProjection);
        }
        if (row.dispatchProjection && (row.status !== 'PENDING' || row.error ||
            row.topic !== 'nexus.platform.notifications' || !row.aggregateId)) singleOnly.add(tenant);
      }
      for (const row of messages) {
        if (row.dispatchProjection && row.dispatchTenant !== undefined && !singleOnly.has(row.dispatchTenant)) {
          grouped.add(row);
        }
      }
    }
    const projections = [...grouped];
    const records = projections.length > 1 ? projections.map(m => this.kafkaRecord(m)) : [];
    if (records.length < 2 || Buffer.byteLength(JSON.stringify(records)) > 256 * 1024) grouped.clear();

    let delivered = 0;
    let completed = 0;
    const blocked = new Set<string>();
    const blockedProjections = new Set<string>();
    for (const message of messages) {
      if (grouped.has(message)) {
        // One send in the first projection slot. Ordinary records retain
        // their order. On contention or uncertain ack, none of this group
        // can be retried from the stale page, even after a successful release.
        if (message !== projections[0]) continue;
        if (await this.sendProjections(svc, projections, records)) {
          delivered += projections.length;
          completed += projections.length;
        } else if (this.isBrokerReady && !this.isBrokerReady()) {
          break;
        }
        continue;
      }
      const tenant = message.dispatchTenant;
      const barriers = message.dispatchProjection ? blockedProjections : blocked;
      if (tenant !== undefined && barriers.has(tenant)) continue;
      const claimedAt = new Date();
      const claimed = await svc.prisma.outboxMessage.updateMany({
        where: { id: message.id, updatedAt: message.updatedAt, ...eligible },
        data: { status: 'PROCESSING', updatedAt: claimedAt },
      });
      if (claimed.count !== 1) {
        // Live leases and lost compare-and-set races both mean another
        // sender may still be working on this tenant lane's earlier message.
        if (tenant !== undefined) barriers.add(tenant);
        continue;
      }
      const owner = { id: message.id, status: 'PROCESSING', updatedAt: claimedAt };
      const updates: Array<Prisma.PrismaPromise<OutboxMessage>> = [];
      let published = false;
      let lastError: Error | undefined;

      try {
        await this.publishWithRetry(message);
        published = true;
        this.log.info(
          { service: svc.name, messageId: message.id, topic: message.topic },
          'Published outbox message'
        );
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        this.log.warn(
          { service: svc.name, messageId: message.id, error: lastError.message },
          'Failed to publish outbox message after retries'
        );
      }

      if (published) {
        updates.push(
          svc.prisma.outboxMessage.update({
            where: owner,
            data: { status: 'SENT', sentAt: new Date(), error: null },
          })
        );
      } else if (this.isBrokerReady && !this.isBrokerReady()) {
        // The broker is not up. This is not a bad message, it is an absent
        // broker: leave the row PENDING so the next poll retries it, and stop
        // this batch here rather than burning the rest of it against a socket
        // that is not there. Marking these FAILED would empty the outbox into
        // the DLQ on a cold start, which is the one moment it must not happen.
        this.log.warn(
          {
            service: svc.name,
            messageId: message.id,
            remaining: messages.length - messages.indexOf(message),
          },
          'Broker is not reachable; leaving outbox messages PENDING and retrying next poll'
        );
        await svc.prisma.outboxMessage.update({ where: owner, data: { status: 'PENDING' } });
        break;
      } else if (svc.name === 'crm' && lastError &&
                 retryActivitySchedule(message, this.parseHeadersJson(message), lastError)) {
        // Return the existing claim to the durable queue. Keep its original
        // event ID and revision so a duplicate cannot re-arm a sent reminder.
        await svc.prisma.outboxMessage.update({
          where: owner,
          data: { status: 'PENDING', error: 'Activity reminder publication timed out' },
        });
        this.log.warn({ service: svc.name, messageId: message.id },
          'Activity reminder acknowledgement uncertain; retrying on the next poll');
        if (tenant === undefined) break;
        barriers.add(tenant);
        continue;
      } else {
        // publishWithRetry already retried the Kafka send this.maxRetries times.
        // The OutboxMessage schema has no retry counter, so a persistent failure
        // is marked FAILED (excluded from future polls) and routed to the DLQ.
        updates.push(
          svc.prisma.outboxMessage.update({
            where: owner,
            data: {
              status: 'FAILED',
              error: lastError!.message,
            },
          })
        );

        this.log.error(
          { service: svc.name, messageId: message.id, topic: message.topic },
          'Message failed to publish; marking FAILED'
        );
        if (this.dlqEnabled) {
          try {
            await this.sendToDLQ(message, lastError!);
          } catch (dlqErr) {
            this.log.error(
              { err: dlqErr, service: svc.name, messageId: message.id },
              'Failed to send message to DLQ'
            );
          }
        }
      }
      // Finish each claim before starting the next send so that a slow batch
      // cannot strand successfully delivered messages beyond the lease.
      try {
        await svc.prisma.$transaction(updates);
        completed++;
        if (published) delivered++;
      } catch (err) {
        this.effectProbes?.recordIntervalFailure(svc.name, err);
        this.log.error({ err, service: svc.name }, 'Failed to finalize outbox claim');
        return;
      }
    }

    this.effectProbes?.recordInterval(svc.name, messages.length, completed);

    const duration = Date.now() - batchStart;
    this.log.info(
      { service: svc.name, count: messages.length, durationMs: duration },
      'Batch processed'
    );
    return delivered > 0 && delivered === this.batchSize;
  }

  // A lease must cover every row before a grouped send. Never acknowledge
  // a partial claim. PostgreSQL rolls the whole set back on contention.
  private async sendProjections(
    svc: ServiceConnection, rows: OutboxMessage[],
    records: Array<{ key: string; value: string; headers: Record<string, string> }>,
  ) {
    const lease = new Date();
    const contention = new Error('Lost projection claim');
    try {
      await svc.prisma.$transaction(async tx => {
        const claim = await tx.outboxMessage.updateMany({
          where: { status: 'PENDING', OR: rows.map(({ id, updatedAt }) => ({ id, updatedAt })) },
          data: { status: 'PROCESSING', updatedAt: lease },
        });
        if (claim.count !== rows.length) throw contention;
      });
    } catch (error) {
      if (error === contention) return false;
      throw error;
    }
    const owner = { status: 'PROCESSING', updatedAt: lease, id: { in: rows.map(m => m.id) } };
    try {
      await this.producer.send({ topic: 'nexus.platform.notifications', messages: records });
    } catch (error) {
      // An ambiguous send may have reached Kafka. Keep stable event IDs and
      // force the ordinary per-row retry and failure policy on the next poll.
      await svc.prisma.outboxMessage.updateMany({
        where: owner, data: { status: 'PENDING', error: 'Unconfirmed reminder batch' },
      });
      this.log.warn({ error, count: rows.length }, 'Retrying reminder projections individually');
      return false;
    }
    const finalized = await svc.prisma.outboxMessage.updateMany({
      where: owner, data: { status: 'SENT', sentAt: new Date(), error: null },
    });
    if (finalized.count !== rows.length) {
      throw new Error('Reminder batch lost a lease before finalization');
    }
    return true;
  }

  private kafkaRecord(message: OutboxMessage) {
    const headers = this.buildHeaders(message);
    // Consumers (NexusConsumer) parse the message VALUE and dispatch on
    // `event.type`, so publish the NexusKafkaEvent envelope — not the bare
    // payload. The outbox stores only the payload, so rebuild the envelope from
    // the payload + the eventType/tenantId carried in the headers JSON.
    const h = this.parseHeadersJson(message);
    const eventType = typeof h.eventType === 'string' ? h.eventType : '';
    const tenantId = typeof h.tenantId === 'string' ? h.tenantId : '';
    const createdAt =
      message.createdAt instanceof Date ? message.createdAt.toISOString() : new Date().toISOString();
    const value = JSON.stringify({
      type: eventType,
      tenantId,
      correlationId: message.id,
      ...(typeof h.causationDepth === 'number' && Number.isSafeInteger(h.causationDepth) && h.causationDepth >= 0
        ? { causationDepth: h.causationDepth } : {}),
      ...(typeof h.rootEventId === 'string' && h.rootEventId ? { rootEventId: h.rootEventId } : {}),
      payload: message.payload,
      eventId: message.id,
      timestamp: createdAt,
      version: 1,
      source: typeof h.source === 'string' ? h.source : 'outbox-relay',
    });
    return { key: tenantId || message.id, value, headers };
  }

  private async publishWithRetry(message: OutboxMessage): Promise<void> {
    const record = this.kafkaRecord(message);

    let lastErr: Error | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        await this.producer.send({
          topic: message.topic,
          messages: [record],
        });
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt < this.maxRetries) {
          const delay = 100 * 2 ** attempt;
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }
    throw lastErr;
  }

  /** The headers JSON column written by @nexus/outbox, as a plain object. */
  private parseHeadersJson(message: OutboxMessage): Record<string, unknown> {
    return message.headers && typeof message.headers === 'object' && !Array.isArray(message.headers)
      ? (message.headers as Record<string, unknown>)
      : {};
  }

  private buildHeaders(message: OutboxMessage): Record<string, string> {
    // eventType/tenantId are carried in the headers JSON written by @nexus/outbox
    // (not as dedicated columns, which some services' tables lack).
    const h = this.parseHeadersJson(message);
    const base: Record<string, string> = {
      eventType: typeof h.eventType === 'string' ? h.eventType : '',
      tenantId: typeof h.tenantId === 'string' ? h.tenantId : '',
      aggregateId: message.aggregateId ?? '',
      source: 'outbox-relay',
    };

    if (
      message.headers &&
      typeof message.headers === 'object' &&
      !Array.isArray(message.headers)
    ) {
      for (const [k, v] of Object.entries(
        message.headers as Record<string, unknown>
      )) {
        if (Object.prototype.hasOwnProperty.call(message.headers, k)) {
          base[k] = typeof v === 'string' ? v : JSON.stringify(v);
        }
      }
    }

    return base;
  }

  private async sendToDLQ(
    message: OutboxMessage,
    error: Error
  ): Promise<void> {
    const headers: Record<string, string> = {
      ...this.buildHeaders(message),
      originalTopic: message.topic,
      errorMessage: error.message,
      failedAt: new Date().toISOString(),
    };

    await this.producer.send({
      topic: `${message.topic}.dlq`,
      messages: [
        {
          key: message.id,
          value: JSON.stringify(message.payload),
          headers,
        },
      ],
    });
  }
}
