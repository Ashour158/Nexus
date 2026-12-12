import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler } from '@nexus/kafka';

/**
 * Register a consumer handler that runs inside the tenant scope of the event.
 *
 * The wrapper goes around the handler, not around the registration. An earlier
 * version registered the handler itself - `onTenantEvent(consumer, t, fn)` - and
 * that hid both loops from the event-contract guard, which reads registrations off
 * `consumer.on(<event>, ...)`: it saw one unresolvable `consumer.on(eventType,
 * ...)` inside the helper instead of the two loop registrations, and the
 * allowlisted unsupported finding for the `t` loop variable went stale. Keeping
 * `consumer.on` at the call site keeps that finding the one it was.
 *
 * Both consumer loops in this service registered handlers that ran under the
 * Prisma extension, which read a request-context store a consumer never fills:
 * the tenant came from nothing, so an engagement event either threw or stamped
 * nothing. With the tenant-scoped client that is a refusal, so the binding has to
 * be at the handler, and the tenant has to come from the event envelope rather
 * than a payload field the publisher wrote.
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
