import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The transaction a write is currently running in, if any.
 *
 * This lives in @nexus/shared-types, not in service-utils and not in
 * @nexus/outbox, because both need to see it and neither may depend on the
 * other: @nexus/outbox reaches service-utils through @nexus/kafka, so an import
 * in the other direction would close a dependency cycle. shared-types is the
 * one package both already depend on, and it depends on nothing.
 *
 * The rule it carries: a write and the outbox row that announces it must share
 * one connection and one commit. The transaction opener (service-utils) puts
 * the transaction here; the outbox writer reads it and writes the row on it.
 */
export interface AmbientTransactionClient {
  $executeRawUnsafe: (sql: string, ...values: unknown[]) => Promise<unknown>;
  /**
   * The tagged-template form. The outbox writer uses this one, so a row written
   * through the ambient transaction and a row written through a caller's `tx`
   * are the same statement rather than two copies that can drift.
   */
  $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
}

const storage = new AsyncLocalStorage<AmbientTransactionClient>();

export function getAmbientTransaction(): AmbientTransactionClient | undefined {
  return storage.getStore();
}

export function runInAmbientTransaction<T>(
  tx: AmbientTransactionClient,
  fn: () => Promise<T>
): Promise<T> {
  return storage.run(tx, fn);
}
