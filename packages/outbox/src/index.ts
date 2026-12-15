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
import { getAmbientTransaction } from '@nexus/shared-types';

/**
 * A database refusal, not a transport problem.
 *
 * SQLSTATE class 42 is "syntax error or access rule violation" (42501 is
 * insufficient_privilege, which is what a row level security policy raises) and
 * class 23 is "integrity constraint violation". Both mean the row we asked the
 * database to write is wrong: a refused INSERT will be refused again on every
 * write of the same shape, so it is a bug in the code, never weather.
 */
const REFUSAL_SQLSTATE = /^(42|23)[0-9A-Z]{3}$/;

/**
 * The database refused the outbox row. This is a bug, not a broker blip.
 *
 * The message starts with a stable marker and carries the context a reader needs
 * without a stack: which service, which model and event, and the SQLSTATE. The
 * code is on the error too, so a log line or a response body can be told apart
 * from a generic 500 without reading the stack.
 */
export class OutboxWriteRefusedError extends Error {
  readonly code = 'OUTBOX_REFUSED';
  readonly sqlState?: string;
  readonly model?: string;
  readonly eventType?: string;

  constructor(
    message: string,
    options: { sqlState?: string; model?: string; eventType?: string; cause?: unknown } = {}
  ) {
    super(message);
    this.name = 'OutboxWriteRefusedError';
    this.sqlState = options.sqlState;
    this.model = options.model;
    this.eventType = options.eventType;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

export interface OutboxRefusalContext {
  service?: string;
  model?: string;
  eventType?: string;
}

/**
 * Re-raises a refusal with the context of the caller, so the error says which
 * service, model and event failed and with which SQLSTATE, in the message itself.
 */
export function withOutboxContext(err: unknown, context: OutboxRefusalContext): OutboxWriteRefusedError {
  const refusal =
    err instanceof OutboxWriteRefusedError
      ? err
      : new OutboxWriteRefusedError(String((err as Error)?.message ?? err), { cause: err });
  const parts = [
    'OUTBOX_REFUSED',
    context.service ? `service=${context.service}` : '',
    context.model ? `model=${context.model}` : '',
    context.eventType ? `event=${context.eventType}` : '',
    refusal.sqlState ? `sqlstate=${refusal.sqlState}` : '',
  ].filter(Boolean);
  return new OutboxWriteRefusedError(`${parts.join(' ')}: ${refusal.message}`, {
    sqlState: refusal.sqlState,
    model: context.model,
    eventType: context.eventType,
    cause: refusal,
  });
}

function sqlStateOf(err: unknown): string | undefined {
  const e = err as { code?: unknown; meta?: { code?: unknown } } | null | undefined;
  // Prisma puts the database's SQLSTATE in meta.code for a raw statement, and
  // uses plain SQLSTATEs as codes itself in a few paths. Prisma's own error
  // codes look similar ("P2003") and are handled separately, so only digits are
  // read here.
  if (e && typeof e.meta?.code === 'string') return e.meta.code;
  if (e && typeof e.code === 'string' && /^[0-9]{5}$/.test(e.code)) return e.code;
  return undefined;
}

/**
 * True when the database refused the row we wrote. A caller that catches an
 * outbox failure must not treat this as a transient error: swallowing it turns a
 * programming error into an event that silently never existed.
 */
export function isOutboxWriteRefusal(err: unknown): boolean {
  if (err instanceof OutboxWriteRefusedError) return true;
  // Prisma's own constraint codes are SQLSTATE class 23 wearing a different hat.
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (code === 'P2002' || code === 'P2003' || code === 'P2004') return true;
  const state = sqlStateOf(err);
  return state ? REFUSAL_SQLSTATE.test(state) : false;
}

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
  /** Used only by `scheduleDetached()`, which deliberately does not open one. */
  $executeRaw: (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<unknown>;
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

/**
 * The outbox row was about to be written outside any transaction.
 *
 * A row written on the base client commits on its own connection, immediately.
 * If the write it announces then rolls back, the event is already out: a phantom
 * event for a row that does not exist, and the opposite failure - a row that
 * commits with no event - is silent. Neither is recoverable after the fact, so
 * the writer refuses instead of guessing.
 */
export class OutboxNotInTransactionError extends Error {
  readonly code = 'OUTBOX_NOT_IN_TRANSACTION';

  constructor(message: string) {
    super(message);
    this.name = 'OutboxNotInTransactionError';
  }
}

export class OutboxWriter {
  constructor(private prisma: OutboxPrismaClient) {}

  /**
   * Writes the outbox row so it commits with the write it announces.
   *
   * Refuses when it cannot: with no ambient transaction and the base client in
   * hand, the row would commit on its own. If a caller genuinely needs an event
   * with no business write to share a commit with, the opt-out is
   * `scheduleDetached()` - a separate name rather than a boolean argument, so it
   * is greppable and countable.
   */
  async schedule(
    tx: OutboxTransactionClient,
    message: OutboxMessage
  ): Promise<void> {
    validateTopic(message.topic);
    const ambient = getAmbientTransaction();
    if (!ambient && (tx as unknown) === (this.prisma as unknown)) {
      throw new OutboxNotInTransactionError(
        'OUTBOX_NOT_IN_TRANSACTION: schedule() was handed the base client outside any transaction, ' +
          'so the outbox row would commit on its own connection and the event could outlive a rollback. ' +
          'Pass the transaction client, or call scheduleDetached() if a detached event is really what you mean.'
      );
    }
    return this.insert(ambient ?? tx, message);
  }

  /**
   * The named opt-out: writes the row on the base client, committing immediately,
   * for an event that has no business write to commit with.
   *
   * There are no call sites today, and a test asserts that number so a new one is
   * a deliberate, visible edit rather than a quiet second way to write events.
   */
  async scheduleDetached(message: OutboxMessage): Promise<void> {
    validateTopic(message.topic);
    return this.insert(this.prisma, message);
  }

  private async insert(
    client: OutboxTransactionClient,
    message: OutboxMessage
  ): Promise<void> {
    // "updatedAt" is NOT NULL with no DB default and must be set explicitly on
    // this raw INSERT (see note in OutboxPublisher.publish).
    try {
      await client.$executeRaw`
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
                )
      `;
    } catch (err) {
      if (isOutboxWriteRefusal(err)) {
        throw new OutboxWriteRefusedError(
          `the database refused the outbox row for ${message.topic}: the row we write does not satisfy the policies, and it will be refused on every write until it is fixed`,
          { sqlState: sqlStateOf(err), cause: err }
        );
      }
      throw err;
    }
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
    // The row that announces a write has to commit with the write. When the
    // caller is inside a transaction the scoped client opened, this uses that
    // transaction instead of the client it was handed - which is the base
    // client in every service's Prisma extension. Writing on the base client
    // took a SECOND connection from the same pool, so a write inside a
    // transaction at connectionLimit 3 could wait out poolTimeout behind its
    // own outbox row, and a write that rolled back still left a committed row
    // announcing an event for a row that does not exist.
    const writer = getAmbientTransaction() ?? tx;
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
    try {
      await writer.$executeRawUnsafe(
        sql,
        topic,
        meta.tenantId,
        JSON.stringify(payload),
        meta.aggregateId ?? null,
        meta.correlationId ?? meta.eventType,
        JSON.stringify({ eventType: meta.eventType, source: this.serviceName, tenantId: meta.tenantId })
      );
    } catch (err) {
      if (isOutboxWriteRefusal(err)) {
        throw new OutboxWriteRefusedError(
          `OUTBOX_REFUSED topic=${topic} sqlstate=${sqlStateOf(err) ?? 'unknown'}: the row we write does not satisfy the policies, and it will be refused on every write until it is fixed`,
          { sqlState: sqlStateOf(err), cause: err }
        );
      }
      throw err;
    }
  }
}
