import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler, NexusConsumer } from '@nexus/kafka';

/**
 * Register a consumer handler that runs inside the tenant scope of the event it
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
 * One helper rather than twenty-three copies: a per-handler wrapper is how the
 * same wrapper drifts in one file and nobody notices.
 *
 * An event with no tenantId is refused rather than handled unscoped. It cannot be
 * handled correctly - there is no tenant to write to - and a thrown error is
 * retried and then dead-lettered, which is where an event shaped like that
 * belongs.
 */
export function onTenantEvent(
  consumer: NexusConsumer,
  eventType: string,
  handler: EventHandler
): NexusConsumer {
  return consumer.on(eventType, async (event, rawMessage) => {
    const tenantId = (event as { tenantId?: unknown } | null | undefined)?.tenantId;
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      throw new Error(
        `${eventType} arrived with no tenantId on the envelope; refusing to handle it unscoped`
      );
    }
    return runInTenantScope({ tenantId }, () => handler(event, rawMessage));
  });
}
