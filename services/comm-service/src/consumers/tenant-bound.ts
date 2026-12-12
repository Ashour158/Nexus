import { runInTenantScope } from '@nexus/service-utils';
import type { EventHandler, NexusConsumer } from '@nexus/kafka';

/**
 * Register a consumer handler that runs inside the tenant scope of the event.
 *
 * The handlers here read and write email templates, sequences, comm outbox rows
 * and mail accounts, and none of them bound a tenant: they ran under the Prisma
 * extension, which took its tenant from a request-context store a consumer never
 * fills, so on the consumer path it either threw or stamped nothing. With the
 * scoped client that is a refusal, so the binding has to be at the handler.
 *
 * The tenant comes from the event envelope. A payload field is not good enough:
 * the envelope is what the transport carries and what the relay writes from the
 * outbox column, and a handler that trusts a payload field can be pointed at
 * another tenant by whatever published the event.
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
