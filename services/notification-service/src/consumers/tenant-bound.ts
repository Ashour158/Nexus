import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler } from '@nexus/kafka';

/**
 * Wrap a consumer handler so it runs inside the tenant scope of the event it
 * received.
 *
 * Every handler in this service writes notifications, and every one of them used
 * to rely on the in-app channel entering the scope for it. That covered the
 * in-app write and nothing else: the preference lookups and the email, SMS, push
 * and WhatsApp sends that the same handler performs ran with no tenant in scope,
 * which the tenant-bound client now refuses. Binding at the handler is the one
 * place that covers the whole fan-out, and it reads the tenant from the verified
 * event envelope, never from a payload field the publisher could set.
 *
 * The wrapper goes around the handler, not around the registration. An earlier
 * version of this file registered the handler itself - `onTenantEvent(consumer,
 * 'quote.sent', fn)` - and that hid every handler in the service from the
 * event-contract guard, which reads registrations off `consumer.on(<event>, ...)`:
 * it saw one unresolvable `consumer.on(eventType, ...)` inside the helper and none
 * of the twenty-three real ones. Three allowlisted findings then went stale
 * because their handlers had become invisible, which the guard correctly reports
 * as a configuration error rather than passing. Keeping `consumer.on` at the call
 * site with a literal event name keeps those findings visible and real.
 *
 * An event with no tenantId is refused rather than handled unscoped. It cannot be
 * handled correctly - there is no tenant to write to - and a thrown error is
 * retried and then dead-lettered, which is where an event shaped like that
 * belongs.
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
