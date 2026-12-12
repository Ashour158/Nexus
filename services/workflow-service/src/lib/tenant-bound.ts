import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler } from '@nexus/kafka';

/**
 * Wrap a consumer handler so it runs inside the tenant scope of the event it
 * received.
 *
 * This service's eight consumer units wrote through a bare client with the tenant
 * passed as an argument and nothing checking it, so a handler that lost the
 * argument read and wrote across tenants. With the tenant-scoped client that is a
 * refusal, so the binding happens at the handler, and it reads the tenant from the
 * verified event envelope rather than a payload field the publisher wrote.
 *
 * The wrapper goes around the handler, not around the registration. Registering
 * through a helper - `onTenantEvent(consumer, 'deal.created', fn)` - hides every
 * handler from the event-contract guard, which reads registrations off
 * `consumer.on(<event>, ...)`: it then sees one unresolvable
 * `consumer.on(eventType, ...)` inside the helper and none of the real ones, which
 * is how four other services in this fleet went red on stale allowlist entries.
 * Keeping `consumer.on` at the call site keeps the guard able to see what this
 * service consumes.
 *
 * An event with no tenantId is refused rather than handled unscoped: there is no
 * tenant to write to, and a throw is retried and then dead-lettered, which is where
 * an event shaped like that belongs.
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
