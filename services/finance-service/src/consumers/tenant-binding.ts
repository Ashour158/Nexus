import { runInTenantScope } from '@nexus/service-utils';

interface LoggerLike {
  info?: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

/**
 * Run a Kafka handler with the event's tenant bound to the session.
 *
 * A consumer has no request scope, so without this the tenant-bound client throws
 * on the first query. That is the behaviour we want, but it turns a malformed
 * event into a thrown handler, so the two cases are handled differently on
 * purpose:
 *
 *   - an event with a tenant: bound, and every query it makes runs inside that
 *     tenant's session;
 *   - an event with no tenant: skipped, and logged at warn. It is not run
 *     unscoped, because an unscoped handler in a service holding invoices is the
 *     exact failure the binding exists to prevent, and it is not thrown either,
 *     because one bad event must not stop the consumer loop.
 *
 * `topic` is the event type, so the log line names which stream carried the event
 * that could not be bound.
 */
export function withEventTenant<T>(
  tenantId: string | undefined,
  topic: string,
  log: LoggerLike,
  handler: () => Promise<T>
): Promise<T | undefined> {
  const tenant = typeof tenantId === 'string' ? tenantId.trim() : '';
  if (!tenant) {
    log.warn(
      { topic },
      'consumer event carried no tenantId; skipped rather than run unscoped'
    );
    return Promise.resolve(undefined);
  }
  return runInTenantScope({ tenantId: tenant }, handler);
}
