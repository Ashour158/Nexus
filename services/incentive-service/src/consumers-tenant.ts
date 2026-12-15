import type { NexusConsumer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';

/**
 * Subscribe a handler that runs inside the event's tenant.
 *
 * Every consumer in this service queries through the tenant-scoped client, which refuses a query
 * with no tenant bound (packages/service-utils/src/tenant-scope.ts): a query that silently runs
 * unscoped is how one tenant's rows reach another tenant's handler. The binding therefore has to
 * happen once per event, before the handler body runs, from the envelope's `tenantId`.
 *
 * An event that carries no tenantId runs nothing. Skipping is deliberate rather than lazy: the
 * alternative is a handler querying with nothing bound, and under the launch posture that query
 * returns nothing anyway, so the observable outcome is the same while the unscoped access is not.
 *
 * `consumer.on(topic, handler)` becomes `onWithTenant(consumer, topic, handler)` - same argument
 * order with the consumer first - so no handler body had to change.
 */
export function onWithTenant(
  consumer: NexusConsumer,
  topic: string,
  handler: (event: any) => Promise<void>,
): void {
  consumer.on(topic, async (event: any) => {
    const tenantId = typeof event?.tenantId === 'string' && event.tenantId.length > 0 ? event.tenantId : undefined;
    if (!tenantId) {
      // Speak, do not just skip. Under the policies a handler with nothing bound would have
      // returned nothing anyway, so an absence here is indistinguishable from an empty result:
      // without this line a producer that stopped setting tenantId would look like a quiet tenant.
      const eventId = (event as any)?.id ?? (event as any)?.eventId ?? 'unknown';
      // eslint-disable-next-line no-console
      console.warn(
        `[tenant-binding] skipped ${topic} handler: event ${String(eventId)} has no tenantId, so nothing was bound and nothing ran`,
      );
      return;
    }
    await runInTenantScope({ tenantId }, () => handler(event));
  });
}
