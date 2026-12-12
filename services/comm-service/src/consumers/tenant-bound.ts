import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler } from '@nexus/kafka';

/**
 * Register a consumer handler that runs inside the tenant scope of the event.
 *
 * The handlers here read and write email templates, sequences, comm outbox rows
 * and mail accounts, and none of them bound a tenant: they ran under the Prisma
 * extension, which took its tenant from a request-context store a consumer never
 * fills, so on the consumer path it either threw or stamped nothing. With the
 * scoped client that is a refusal, so the binding has to be at the handler.
 *
 * The wrapper goes around the handler, not around the registration. An earlier
 * version registered the handler itself - `onTenantEvent(consumer, 'quote.sent',
 * fn)` - and that hid every handler in the service from the event-contract guard,
 * which reads registrations off `consumer.on(<event>, ...)`: it saw one
 * unresolvable `consumer.on(eventType, ...)` inside the helper and none of the
 * real ones. The allowlisted unpublished quote.sent finding then went stale
 * because its handler had become invisible, which the guard correctly reports as
 * a configuration error rather than passing. Keeping `consumer.on` at the call
 * site with a literal event name keeps the finding visible and real.
 *
 * The tenant comes from the event envelope. A payload field is not good enough:
 * the envelope is what the transport carries and what the relay writes from the
 * outbox column, and a handler that trusts a payload field can be pointed at
 * another tenant by whatever published the event.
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
