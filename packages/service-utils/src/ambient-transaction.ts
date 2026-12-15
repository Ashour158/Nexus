/**
 * Outbox rows that commit with the write they announce.
 *
 * The outbox writer puts its row on `getAmbientTransaction() ?? tx`. In every
 * service's Prisma extension the `tx` it is handed is the BASE client, so the
 * ambient store is the only thing that makes the row share the write's
 * connection and commit. Only the tenant-scoped wrapper sets it, and only for
 * `$transaction` calls made through that wrapper.
 *
 * A service that opens `prisma.$transaction(...)` on its own extended client
 * therefore writes its business row inside a transaction and its outbox row on
 * a second connection, which commits immediately. Roll the transaction back and
 * the event is already published: a phantom event for a row that does not exist.
 * That was crm, leads and quotes. crm-service's own comment called it a
 * "best-effort outbox write", and a test in that service asserted the phantom
 * row as the expected result.
 *
 * This wraps a client so its own `$transaction` publishes the transaction it
 * opens to the ambient store, which is what the tenant-scoped wrapper already
 * does for its callers. One helper, applied where each service builds its
 * client, rather than the same six lines copied per service: the copy that
 * drifts stops setting the store, and the symptom is a phantom event rather
 * than a crash, so nobody notices.
 */

import { runInAmbientTransaction } from '@nexus/shared-types';

/**
 * Returns the client with `$transaction` overridden so its callback runs inside
 * the ambient transaction.
 *
 * The array form of `$transaction` is passed straight through: it is a batch of
 * statements that commit together, with no callback to publish.
 *
 * The client is threaded through `any` because Prisma's `$extends` overloads do
 * not admit overriding a built-in method in the `client` component, which is
 * exactly what this does. The return type is the caller's own client type, so
 * nothing downstream sees the widening.
 */
export function withAmbientTransaction<T>(client: T): T {
  const anyClient = client as any;
  return anyClient.$extends({
    client: {
      $transaction(fn: unknown, ...rest: unknown[]) {
        if (typeof fn !== 'function') return anyClient.$transaction(fn, ...rest);
        return anyClient.$transaction(
          (tx: unknown) =>
            runInAmbientTransaction(tx as never, () => (fn as (tx: unknown) => Promise<unknown>)(tx)),
          ...rest
        );
      },
    },
  }) as T;
}
