import { getKafkaClient, TOPICS } from '@nexus/kafka';
import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import type { AuditEvent } from '@nexus/audit';
import { PrismaClient } from '../../../node_modules/.prisma/audit-consumer-client/index.js';
import type { Consumer, EachMessagePayload } from 'kafkajs';

const TOPIC = TOPICS.AUDIT;

export class AuditConsumer {
  private consumer: Consumer;
  private prisma: PrismaClient;
  private running = false;
  private stopped = false;

  constructor(groupId: string) {
    this.consumer = getKafkaClient().consumer({
      groupId,
      sessionTimeout: 30_000,
      heartbeatInterval: 3_000,
    });
    // AuditLog carries a tenantId and a tenant_isolation policy, so every read and
    // write below happens inside the audited event's own tenant. Read as the
    // application role with no tenant bound, the idempotency check would match
    // nothing (every event would look new) and the append-only write would be
    // rejected; both fail silently in the first case and loudly in the second.
    this.prisma = createTenantScopedClient(new PrismaClient({ log: ['error'] }) as any) as unknown as PrismaClient;
  }

  /**
   * The broker connect on its own, so the caller can put a deadline on it and
   * retry it in the background. Subscribing needs a connection, so `start()` is
   * called once this resolves.
   */
  async connectBroker(): Promise<void> {
    await this.consumer.connect();
  }

  /**
   * Subscribe and run. The connect is the caller's, under a deadline: with no
   * broker reachable, connecting here threw before the service listened, and
   * `restart: always` turned that into a crash loop whose /health never answered.
   */
  async start(options: { connect?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    if (options.connect !== false) await this.consumer.connect();
    if (this.stopped) return;
    // With no committed offset a recovering group must read retained records,
    // including events published while the consumer was joining. Existing
    // offsets still take precedence and AuditLog.id deduplicates redelivery.
    await this.consumer.subscribe({ topic: TOPIC, fromBeginning: true });
    if (this.stopped) return;

    await this.consumer.run({
      autoCommit: false,
      eachMessage: async (payload: EachMessagePayload) => {
        const { topic, partition, message } = payload;
        try {
          await this.processMessage(message);
          await this.consumer.commitOffsets([
            {
              topic,
              partition,
              offset: (BigInt(message.offset) + 1n).toString(),
            },
          ]);
        } catch (err) {
          console.error('AuditConsumer: failed to process message', {
            topic,
            partition,
            offset: message.offset,
            error: err instanceof Error ? err.message : String(err),
          });
          // Returning would allow a subsequent commit to jump over this
          // failed append. Keep this partition on the same offset for retry.
          this.consumer.seek({ topic, partition, offset: message.offset });
          const resume = payload.pause();
          setTimeout(resume, 1000).unref();
        }
      },
    });
    this.running = !this.stopped;
  }

  private async processMessage(message: EachMessagePayload['message']): Promise<void> {
    if (!message.value) {
      console.warn('AuditConsumer: empty message value, skipping');
      return;
    }

    let event: AuditEvent;
    try {
      event = JSON.parse(message.value.toString()) as AuditEvent;
    } catch (err) {
      console.error('AuditConsumer: failed to parse message', err);
      return;
    }

    // Basic validation — reject gracefully if required fields are missing
    if (!event.id || !event.tenantId || !event.actorId || !event.action || !event.resource) {
      console.warn('AuditConsumer: malformed audit event, skipping', {
        id: event.id,
        tenantId: event.tenantId,
        action: event.action,
      });
      return;
    }

    // One binding for the whole unit of work: the idempotency read and the
    // append-only write must see the same tenant, or a duplicate could pass the
    // check in one scope and land in another.
    return runInTenantScope({ tenantId: event.tenantId }, async () => {
    // Idempotency: skip if already exists
    const existing = await this.prisma.auditLog.findUnique({
      where: { id: event.id },
      select: { id: true },
    });

    if (existing) {
      console.debug(`AuditConsumer: skipping already-processed event ${event.id}`);
      return;
    }

    // Build metadata object from event fields and Kafka headers
    const metadata: Record<string, unknown> = {
      ...(event.metadata ?? {}),
      ipAddress: event.ipAddress,
      userAgent: event.userAgent,
    };

    // Append-only write (no UPDATE/DELETE operations)
    await this.prisma.auditLog.create({
      data: {
        id: event.id,
        tenantId: event.tenantId,
        actorId: event.actorId,
        actorType: event.actorType,
        action: event.action,
        resource: event.resource,
        resourceId: event.resourceId ?? null,
        changes: event.changes as any,
        metadata: metadata as any,
        timestamp: event.timestamp ? new Date(event.timestamp) : new Date(),
        correlationId: message.headers?.correlationId?.toString() ?? event.correlationId ?? null,
      },
    });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    await this.consumer.disconnect();
    await this.prisma.$disconnect();
  }

  isRunning(): boolean {
    return this.running;
  }
}
