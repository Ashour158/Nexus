import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler } from '@nexus/kafka';

/**
 * Wrap a consumer handler so it runs inside the tenant scope of the event.
 *
 * The wrapper goes around the handler, not around the registration. Registering
 * through a helper - `onTenantEvent(consumer, 'email.received', fn)` - hid every
 * handler in this service from the event-contract guard, which reads registrations
 * off `consumer.on(<event>, ...)`: it saw one unresolvable `consumer.on(eventType,
 * ...)` inside the helper and none of the real ones. The allowlisted unpublished
 * email.received finding then went stale because its handler had become invisible,
 * which the guard correctly reports as a configuration error rather than passing.
 * Keeping `consumer.on` at the call site keeps the finding visible and real.
 *
 * These handlers used to run under the Prisma extension, which read a
 * request-context store a consumer never fills: each handler passed the tenant as an
 * argument to the service layer, but the client underneath had none, so its queries
 * either threw or ran unscoped. With the tenant-scoped client that is a refusal, so
 * the binding has to be at the handler, and the tenant has to come from the event
 * envelope rather than a payload field the publisher wrote.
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
