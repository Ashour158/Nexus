/**
 * Nexus Outbox — Transactional Outbox pattern.
 *
 * Usage:
 *   import { OutboxWriter } from '@nexus/outbox';
 *   const outbox = new OutboxWriter(prisma);
 *   await outbox.withTransaction(async (tx) => {
 *     tx.contact.create({...});
 *     outbox.schedule(tx, { topic: 'contact.created', payload: {...} });
 *   });
 */

import { TOPICS } from '@nexus/kafka';

export interface OutboxTransactionClient {
  $executeRaw: (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<unknown>;
}

export interface OutboxPrismaClient {
  $transaction<T>(
    fn: (tx: OutboxTransactionClient) => Promise<T>
  ): Promise<T>;
}

const VALID_TOPICS = new Set<string>(Object.values(TOPICS));

function validateTopic(topic: string): void {
  if (!VALID_TOPICS.has(topic)) {
    throw new Error(
      `Outbox: topic "${topic}" is not a known Nexus topic. ` +
        `Valid topics: ${Object.values(TOPICS).join(', ')}`
    );
  }
}

export interface OutboxMessage {
  topic: string;
  payload: Record<string, unknown>;
  /**
   * The tenant the row belongs to. It goes into the tenantId column, which is
   * what the row level security policies scope by: a row with a NULL tenantId is
   * invisible to every tenant, and an INSERT from the app role is rejected
   * outright ("new row violates row-level security policy"). It is also copied
   * into the headers JSON, which is where the relay reads it from.
   */
  tenantId?: string;
  aggregateId?: string;
  correlationId?: string;
  headers?: Record<string, string>;
}

export class OutboxWriter {
  constructor(private prisma: OutboxPrismaClient) {}

  async schedule(
    tx: OutboxTransactionClient,
    message: OutboxMessage
  ): Promise<void> {
    validateTopic(message.topic);
    // "updatedAt" is NOT NULL with no DB default and must be set explicitly on
    // this raw INSERT (see note in OutboxPublisher.publish).
    await tx.$executeRaw`
      INSERT INTO "OutboxMessage" (
        id, topic, "tenantId", payload, "aggregateId", "correlationId", headers, status, "createdAt", "updatedAt"
      ) VALUES (
        gen_random_uuid(),
        ${message.topic},
        ${message.tenantId ?? null},
        ${JSON.stringify(message.payload)}::jsonb,
        ${message.aggregateId ?? null},
        ${message.correlationId ?? null},
        ${JSON.stringify({
          ...(message.headers ?? {}),
          ...(message.tenantId ? { tenantId: message.tenantId } : {}),
        })}::jsonb,
        'PENDING',
        NOW(),
        NOW()
      ) VALUES (
        gen_random_uuid(),
        ${message.topic},
        ${JSON.stringify(message.payload)}::jsonb,
        ${message.aggregateId ?? null},
        ${message.correlationId ?? null},
        ${JSON.stringify(message.headers ?? {})}::jsonb,
        'PENDING',
        NOW(),
        NOW()
      )
    `;
  }

  async withTransaction<T>(
    fn: (tx: OutboxTransactionClient, outbox: OutboxWriter) => Promise<T>
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      return fn(tx, this);
    });
  }
}

/**
 * OutboxPublisher — Convenience wrapper used by Prisma extensions.
 *
 * Accepts a client shape with `$executeRawUnsafe` so it can be driven by
 * either a real PrismaClient or a transaction client proxy.
 */
export class OutboxPublisher {
  constructor(private serviceName: string) {}

  async publish(
    tx: { $executeRawUnsafe: (sql: string, ...values: unknown[]) => Promise<unknown> },
    topic: string,
    payload: unknown,
    meta: { eventType: string; tenantId: string; correlationId?: string; aggregateId?: string }
  ): Promise<void> {
    validateTopic(topic);
    // NOTE: "updatedAt" is NOT NULL with no DB default (Prisma manages @updatedAt
    // at the ORM layer, which this raw INSERT bypasses), so it is set here.
    //
    // "tenantId" IS written here. It used to be left NULL with the tenant carried
    // only in the headers JSON, because some services' tables predated the column.
    // Every service's OutboxMessage table has it now, and leaving it NULL was not
    // harmless: the RLS policy scopes by that column, so an INSERT from the app
    // role was rejected and a row that did land was invisible to the tenant that
    // wrote it. The headers copy stays, because that is what the relay reads.
    const sql = `
      INSERT INTO "OutboxMessage" (
        id, topic, "tenantId", payload, "aggregateId", "correlationId", headers, status, "createdAt", "updatedAt"
      ) VALUES (
        gen_random_uuid(),
        $1,
        $2,
        $3::jsonb,
        $4,
        $5,
        $6::jsonb,
        'PENDING',
        NOW(),
        NOW()
      )
    `;
    await tx.$executeRawUnsafe(
      sql,
      topic,
      meta.tenantId,
      JSON.stringify(payload),
      meta.aggregateId ?? null,
      meta.correlationId ?? meta.eventType,
      JSON.stringify({ eventType: meta.eventType, source: this.serviceName, tenantId: meta.tenantId })
    );
  }
}
