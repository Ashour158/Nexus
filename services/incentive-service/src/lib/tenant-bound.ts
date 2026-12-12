import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler } from '@nexus/kafka';

/**
 * Wrap a consumer handler so it runs inside the tenant scope of the event it
 * received.
 *
 * These handlers write contest entries, metric counters, badge awards and
 * commission statements, and they used to do it through an unscoped client with
 * the tenant passed in as an argument. With the tenant-scoped client that is a
 * refusal, so the binding has to happen at the handler, and it has to come from
 * the event envelope rather than a payload field the publisher wrote.
 *
 * The wrapper goes around the handler, not around the registration. Registering
 * through a helper - `onTenantEvent(consumer, 'deal.won', fn)` - hides every
 * handler from the event-contract guard, which reads registrations off
 * `consumer.on(<event>, ...)`. Keeping the registration at the call site keeps the
 * guard able to see what this service consumes.
 *
 * An event with no tenantId is refused rather than handled unscoped: there is no
 * tenant to write to, and a throw is retried and then dead-lettered, which is
 * where an event shaped like that belongs.
 */
export function tenantBound(eventType: string, handler: EventHandler): EventHandler {
  return async (event, rawMessage) => {
    const tenantId = (event as { tenantId?: unknown } | null | undefined)?.tenantId;
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      throw new Error(
        `${eventType} arrived with no tenantId on the envelope; refusing to handle it unscoped`
      );
    }
    return runInTenantScope({ tenantId }, () => handler(event, rawMessage));
  };
}
