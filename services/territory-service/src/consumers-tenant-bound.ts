import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler, NexusConsumer } from '@nexus/kafka';

/**
 * Register a consumer handler that runs inside the tenant scope of the event.
 *
 * Both consumer loops in this service registered handlers that ran under the
 * Prisma extension, which read a request-context store a consumer never fills.
 * Each handler took the tenant as an explicit argument, but the client underneath
 * had none, so the query either ran with the extension's fallback (nothing) or
 * threw. With the tenant-scoped client that is a refusal, so the binding has to
 * be at the handler, and the tenant has to come from the event envelope rather
 * than a payload field the publisher wrote.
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
