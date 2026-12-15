import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler } from '@nexus/kafka';

/**
 * Wrap a consumer handler so it runs inside the tenant scope of the event.
 *
 * The wrapper goes around the handler, not around the registration. Registering
 * through a helper - `onTenantEvent(consumer, 'lead.created', fn)` - hid both
 * handlers in this service from the event-contract guard, which reads
 * registrations off `consumer.on(<event>, ...)`: it saw one unresolvable
 * `consumer.on(eventType, ...)` inside the helper and neither of the real ones,
 * so the generated event documentation described a service with no consumers and
 * went stale. Keeping `consumer.on` at the call site keeps both handlers visible.
 *
 * Both consumer loops in this service registered handlers that ran under the
 * Prisma extension, which read a request-context store a consumer never fills.
 * Each handler took the tenant as an explicit argument, but the client underneath
 * had none, so the query either ran with the extension's fallback (nothing) or
 * threw. With the tenant-scoped client that is a refusal, so the binding has to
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
